import io
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.book_splitter import (
    PageTextInfo,
    TextSpan,
    _safe_decrypt_reader,
    analyze_extracted_pages,
    extract_key_signature,
    extract_page_title,
    extract_single_page_pdf_bytes,
    merge_line_spans,
    score_piece_start_page,
    slice_pdf_to_file,
    transform_pdf_point,
)


class TestBookSplitter(unittest.TestCase):
    def test_extract_key_signature(self):
        self.assertEqual(extract_key_signature("d小调 全曲需要弹降si"), "d小调")
        self.assertEqual(extract_key_signature("C 大调 4/4"), "C大调")
        self.assertEqual(extract_key_signature("降B大调练习"), "降B大调")
        self.assertEqual(extract_key_signature("G大调"), "G大调")
        self.assertEqual(extract_key_signature("1 = D  4/4"), "1=D")
        self.assertEqual(extract_key_signature("简谱 1=bB"), "1=bB")
        self.assertEqual(extract_key_signature("无调号文本"), "")

    def test_transform_merge_decrypt_and_spaced_headers(self):
        # Y-flipped & 2x scaled cm matrix (Qt/MuseScore style)
        x_norm, y_top, eff_size = transform_pdf_point(
            cm=[2.0, 0.0, 0.0, -2.0, 0.0, 800.0],
            tm=[1.0, 0.0, 0.0, 1.0, 150.0, 350.0],
            font_size=12.0,
            x0_box=0.0,
            y0_box=0.0,
            width=600.0,
            height=800.0,
        )
        self.assertAlmostEqual(x_norm, 0.5, places=3)
        # abs_y = -2*350 + 800 = 100 -> y_top_norm = 1 - 100/800 = 0.875
        self.assertAlmostEqual(y_top, 0.875, places=3)
        self.assertAlmostEqual(eff_size, 24.0, places=3)

        # Char-by-char CJK title spans merge cleanly
        raw_spans = [
            TextSpan("卡", 0.46, 0.12, 24.0),
            TextSpan("农", 0.51, 0.122, 24.0),
            TextSpan("正文小节文字", 0.30, 0.55, 11.0),
        ]
        merged = merge_line_spans(raw_spans)
        self.assertEqual(len(merged), 2)
        self.assertEqual(merged[0].text, "卡农")
        title, t_score = extract_page_title(PageTextInfo(1, "卡 农", merged))
        self.assertEqual(title, "卡农")
        self.assertGreaterEqual(t_score, 5.0)

        # Spaced CJK template markers still score as piece start
        p = PageTextInfo(
            page_num=2,
            full_text="右 手 重 点：橘色  左 手 重 点：绿色\nPiano\n",
            spans=merged,
        )
        s, reason = score_piece_start_page(p)
        self.assertGreaterEqual(s, 5.0)
        self.assertIn("教学模板曲头", reason)

        # Empty-password decryption called on encrypted reader
        enc_reader = mock.MagicMock(is_encrypted=True)
        _safe_decrypt_reader(enc_reader)
        enc_reader.decrypt.assert_called_once_with("")

        plain_reader = mock.MagicMock(is_encrypted=False)
        _safe_decrypt_reader(plain_reader)
        plain_reader.decrypt.assert_not_called()

    def test_heuristic_splits_teaching_songbook_accurately(self):
        pages = [
            # Page 1: Cover / TOC -> front matter
            PageTextInfo(
                page_num=1,
                full_text="目录\n斯卡布罗集市 ....... 2\n卡农 ....... 4\n",
                spans=[TextSpan("目录", 0.45, 0.12, 24.0)],
            ),
            # Page 2: 《斯卡布罗集市》 start page
            PageTextInfo(
                page_num=2,
                full_text=(
                    "右手重点：橘色 左手重点：绿色\n"
                    "《斯卡布罗集市》是一首古老的英国民歌。\n"
                    "d小调\n"
                    "斯卡布罗集市\n"
                    "Piano\n"
                    "【数字】代表：小节数\n"
                ),
                spans=[
                    TextSpan("右手重点：橘色", 0.72, 0.06, 10.0),
                    TextSpan("左手重点：绿色", 0.72, 0.09, 10.0),
                    TextSpan("斯卡布罗集市", 0.44, 0.12, 22.0),
                    TextSpan("d小调", 0.12, 0.13, 12.0),
                    TextSpan("Piano", 0.08, 0.22, 11.0),
                    TextSpan("【数字】代表：小节数", 0.72, 0.12, 10.0),
                    TextSpan("正文字号参考", 0.30, 0.50, 11.0),
                ],
            ),
            # Page 3: Continuation page with top-left '2' and 'Pno.'
            PageTextInfo(
                page_num=3,
                full_text="2\nPno.\n【15】mi的时值是6拍\n",
                spans=[
                    TextSpan("2", 0.09, 0.08, 12.0),
                    TextSpan("Pno.", 0.08, 0.20, 11.0),
                    TextSpan("【15】mi的时值是6拍", 0.50, 0.10, 11.0),
                ],
            ),
            # Page 4: 《卡农》 start page with intro mentioning 《我的野蛮女友》
            PageTextInfo(
                page_num=4,
                full_text=(
                    "右手重点：橘色 左手重点：绿色\n"
                    "卡农\n"
                    "卡农钢琴版是电影《我的野蛮女友》的配乐\n"
                    "本曲需要踩踏板\n"
                    "Piano\n"
                ),
                spans=[
                    TextSpan("右手重点：橘色", 0.10, 0.08, 10.0),
                    TextSpan("左手重点：绿色", 0.10, 0.11, 10.0),
                    TextSpan("卡农", 0.48, 0.13, 24.0),
                    TextSpan("卡农钢琴版是电影《我的野蛮女友》的配乐", 0.55, 0.14, 10.0),
                    TextSpan("Piano", 0.08, 0.25, 11.0),
                    TextSpan("正文小节文字", 0.30, 0.55, 10.5),
                ],
            ),
            # Page 5: Continuation page with top-left '2' and 'Pno.'
            PageTextInfo(
                page_num=5,
                full_text="2\nPno.\n【42】这里的节奏是四分音符\n",
                spans=[
                    TextSpan("2", 0.10, 0.09, 12.0),
                    TextSpan("Pno.", 0.09, 0.22, 11.0),
                    TextSpan("【42】这里的节奏是四分音符", 0.35, 0.09, 11.0),
                ],
            ),
        ]

        method, pieces = analyze_extracted_pages(pages)
        self.assertEqual(method, "text_layout_heuristic")
        self.assertEqual(len(pieces), 3)

        # Front matter skipped
        self.assertTrue(pieces[0].is_front_matter)
        self.assertFalse(pieces[0].include)
        self.assertEqual((pieces[0].start_page, pieces[0].end_page), (1, 1))

        # Piece 1: 斯卡布罗集市 (pages 2..3)
        self.assertEqual(pieces[1].title, "斯卡布罗集市")
        self.assertEqual(pieces[1].key_signature, "d小调")
        self.assertEqual((pieces[1].start_page, pieces[1].end_page), (2, 3))
        self.assertTrue(pieces[1].include)

        # Piece 2: 卡农 (pages 4..5), NOT 我的野蛮女友!
        self.assertEqual(pieces[2].title, "卡农")
        self.assertEqual((pieces[2].start_page, pieces[2].end_page), (4, 5))
        self.assertTrue(pieces[2].include)

    def test_outline_takes_priority_over_heuristics(self):
        pages = [
            PageTextInfo(i, f"Page {i} C大调", []) for i in range(1, 7)
        ]
        outlines = [("第一首", 2), ("第二首", 5)]
        method, pieces = analyze_extracted_pages(pages, outlines)
        self.assertEqual(method, "pdf_outline")
        self.assertEqual(len(pieces), 3)
        self.assertTrue(pieces[0].is_front_matter)
        self.assertEqual((pieces[0].start_page, pieces[0].end_page), (1, 1))
        self.assertEqual((pieces[1].title, pieces[1].start_page, pieces[1].end_page), ("第一首", 2, 4))
        self.assertEqual((pieces[2].title, pieces[2].start_page, pieces[2].end_page), ("第二首", 5, 6))

    def test_image_only_pdf_returns_manual_fallback(self):
        pages = [PageTextInfo(i, "", []) for i in range(1, 5)]
        method, pieces = analyze_extracted_pages(pages)
        self.assertEqual(method, "manual_fallback")
        self.assertEqual(len(pieces), 1)
        self.assertEqual((pieces[0].start_page, pieces[0].end_page), (1, 4))
        self.assertTrue(pieces[0].include)

    def test_slice_and_single_page_extract_with_mocked_pypdf(self):
        class FakeReader:
            def __init__(self, _path):
                self.pages = [f"P{i}".encode() for i in range(1, 6)]

        class FakeWriter:
            def __init__(self):
                self.pages = []

            def add_page(self, p):
                self.pages.append(p)

            def write(self, fh):
                fh.write(b"%PDF-1.4\n" + b",".join(self.pages))

        fake_mod = mock.MagicMock(PdfReader=FakeReader, PdfWriter=FakeWriter)
        with mock.patch.dict(sys.modules, {"pypdf": fake_mod}):
            single = extract_single_page_pdf_bytes(Path("dummy.pdf"), 3)
            self.assertEqual(single, b"%PDF-1.4\nP3")

            with tempfile.TemporaryDirectory() as tmp:
                out_path = Path(tmp) / "slice.pdf"
                written = slice_pdf_to_file(FakeReader("dummy.pdf"), 2, 4, out_path)
                self.assertEqual(written, 3)
                self.assertEqual(out_path.read_bytes(), b"%PDF-1.4\nP2,P3,P4")

            with self.assertRaises(ValueError):
                extract_single_page_pdf_bytes(Path("dummy.pdf"), 9)


if __name__ == "__main__":
    unittest.main()
