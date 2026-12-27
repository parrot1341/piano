import io
import os
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.batch_importer import (
    BatchRawFile,
    decode_zip_filename,
    extract_zip_to_dir,
    list_server_batch_directory,
    pair_files_by_directory_and_stem,
    parse_filename_metadata,
    resolve_item_metadata,
    scan_server_batch_dir,
)


FAKE_PDF_BYTES = b"%PDF-1.4\n1 0 obj << >> endobj\n%%EOF\n"
FAKE_MID_BYTES = b"MThd\x00\x00\x00\x06\x00\x00\x00\x01\x01\xe0"


class TestFilenameAndMetadataResolution(unittest.TestCase):
    def test_parse_filename_metadata(self):
        m1 = parse_filename_metadata("流行精选/01_卡农.pdf")
        self.assertEqual(m1["title"], "卡农")
        self.assertEqual(m1["folder_tags"], ["流行精选"])
        self.assertFalse(m1["is_generic_name"])

        m2 = parse_filename_metadata("民谣/02_斯卡布罗集市_d小调.pdf")
        self.assertEqual(m2["title"], "斯卡布罗集市")
        self.assertEqual(m2["key_signature"], "d小调")
        self.assertEqual(m2["folder_tags"], ["民谣"])

        m3 = parse_filename_metadata("第03首 天空之城 (G大调).pdf")
        self.assertEqual(m3["title"], "天空之城")
        self.assertEqual(m3["key_signature"], "G大调")

        m4 = parse_filename_metadata("page_1-4.pdf")
        self.assertTrue(m4["is_generic_name"])

        m5 = parse_filename_metadata("split_012.pdf")
        self.assertTrue(m5["is_generic_name"])

    def test_resolve_item_metadata_priority(self):
        # Generic filename -> prefer PDF text title
        generic_meta = parse_filename_metadata("page_1-4.pdf")
        res_generic = resolve_item_metadata(
            generic_meta,
            {
                "pdf_text_title": "卡农",
                "pdf_meta_title": "Microsoft Word - canon.docx",
                "pdf_meta_author": "思思老师",
                "key_signature": "D大调",
                "text_chars": 120,
            },
        )
        self.assertEqual(res_generic["title"], "卡农")
        self.assertEqual(res_generic["title_source"], "pdf_text")
        self.assertEqual(res_generic["key_signature"], "D大调")
        self.assertEqual(res_generic["composer"], "思思老师")

        # Meaningful filename -> keep filename, fill PDF key, expose detected_pdf_title
        named_meta = parse_filename_metadata("05_卡农变奏曲.pdf")
        res_named = resolve_item_metadata(
            named_meta,
            {
                "pdf_text_title": "卡农",
                "pdf_meta_title": "Untitled",
                "pdf_meta_author": "Adobe PDFCreator",
                "key_signature": "1=D",
                "text_chars": 80,
            },
        )
        self.assertEqual(res_named["title"], "卡农变奏曲")
        self.assertEqual(res_named["title_source"], "filename")
        self.assertEqual(res_named["detected_pdf_title"], "卡农")
        self.assertEqual(res_named["key_signature"], "1=D")
        self.assertEqual(res_named["composer"], "")  # junk filtered

        # Generic filename with only scanned image -> fallback to raw stem
        scan_meta = parse_filename_metadata("scan_001.pdf")
        res_scan = resolve_item_metadata(
            scan_meta,
            {
                "pdf_text_title": "",
                "pdf_meta_title": "CamScanner 123",
                "pdf_meta_author": "",
                "key_signature": "",
                "text_chars": 0,
            },
        )
        self.assertEqual(res_scan["title"], "scan_001")
        self.assertEqual(res_scan["title_source"], "filename")
        self.assertIn("扫描图页", res_scan["recognition_note"])


class TestPairingAndZipAndDirectory(unittest.TestCase):
    def test_pair_files_by_directory_and_stem(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            entries = [
                BatchRawFile("专辑A/01_卡农.pdf", root / "1.pdf", 100, "pdf"),
                BatchRawFile("专辑A/01_卡农.mid", root / "1.mid", 20, "align"),
                BatchRawFile("专辑A/01_卡农.json", root / "1.json", 15, "align"),
                BatchRawFile("专辑A/02_夜曲.pdf", root / "2.pdf", 120, "pdf"),
                BatchRawFile("专辑B/01_卡农.pdf", root / "3.pdf", 90, "pdf"),
                BatchRawFile("专辑B/孤立对齐轨.mid", root / "4.mid", 10, "align"),
            ]
            paired, skipped = pair_files_by_directory_and_stem(entries)
            self.assertEqual(len(paired), 3)
            self.assertEqual(paired[0].rel_path, "专辑A/01_卡农.pdf")
            self.assertEqual(paired[0].align_rel_path, "专辑A/01_卡农.mid")  # .mid beats .json
            self.assertIsNone(paired[1].align_rel_path)
            self.assertIsNone(paired[2].align_rel_path)  # different dir does not cross-pair
            # Both lower-priority .json and orphan .mid are reported as skipped
            self.assertEqual(len(skipped), 2)

    def test_decode_zip_filename_utf8_and_gbk(self):
        # UTF-8 flagged entry
        info_utf8 = zipfile.ZipInfo("01_卡农.pdf")
        info_utf8.flag_bits |= 0x800
        self.assertEqual(decode_zip_filename(info_utf8), "01_卡农.pdf")

        # Legacy Windows GBK bytes stored as cp437 without UTF-8 flag
        gbk_name = "流行/02_月光.pdf".encode("gb18030").decode("cp437")
        info_gbk = zipfile.ZipInfo(gbk_name)
        info_gbk.flag_bits &= ~0x800
        self.assertEqual(decode_zip_filename(info_gbk), "流行/02_月光.pdf")

    def test_extract_zip_to_dir_security_and_limits(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            zip_path = root / "scores.zip"
            out_dir = root / "out"

            with zipfile.ZipFile(zip_path, "w") as zf:
                zf.writestr("集子/01_卡农.pdf", FAKE_PDF_BYTES)
                zf.writestr("集子/01_卡农.mid", FAKE_MID_BYTES)
                zf.writestr("__MACOSX/._01_卡农.pdf", b"junk")
                zf.writestr("集子/.DS_Store", b"junk")
                zf.writestr("../evil.pdf", FAKE_PDF_BYTES)
                zf.writestr("集子/notes.txt", b"hello")
                zf.writestr("集子/broken.pdf", b"not a pdf")

            extracted, skipped = extract_zip_to_dir(
                zip_path, out_dir, max_total_bytes=1024 * 1024, max_files=20
            )
            rel_paths = [e.rel_path for e in extracted]
            self.assertEqual(rel_paths, ["集子/01_卡农.pdf", "集子/01_卡农.mid"])
            self.assertFalse((root / "evil.pdf").exists())
            self.assertTrue(any("notes.txt" in s for s in skipped))
            self.assertTrue(any("broken.pdf" in s for s in skipped))

            # Size limit enforced
            with self.assertRaises(ValueError):
                extract_zip_to_dir(zip_path, root / "out_tiny", max_total_bytes=10, max_files=20)

    def test_scan_and_list_server_batch_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "根曲.pdf").write_bytes(FAKE_PDF_BYTES)
            (root / "根曲.mid").write_bytes(FAKE_MID_BYTES)
            sub = root / "流行合集"
            sub.mkdir()
            (sub / "01_梦中的婚礼.pdf").write_bytes(FAKE_PDF_BYTES)
            (sub / "02_克罗地亚狂想曲.pdf").write_bytes(FAKE_PDF_BYTES)
            (sub / ".hidden.pdf").write_bytes(FAKE_PDF_BYTES)
            (root / "合集打包.zip").write_bytes(b"PK\x05\x06" + b"\x00" * 18)

            summary = list_server_batch_directory(root)
            self.assertEqual(summary["total_pdf_count"], 3)
            self.assertEqual(summary["total_align_count"], 1)
            self.assertEqual(summary["root_pdf_count"], 1)
            self.assertEqual(len(summary["subdirs"]), 1)
            self.assertEqual(summary["subdirs"][0]["name"], "流行合集")
            self.assertEqual(summary["subdirs"][0]["pdf_count"], 2)
            self.assertEqual(len(summary["zip_files"]), 1)

            sub_files, _ = scan_server_batch_dir(root, subdir="流行合集")
            self.assertEqual([f.rel_path for f in sub_files], [
                "流行合集/01_梦中的婚礼.pdf",
                "流行合集/02_克罗地亚狂想曲.pdf",
            ])

            with self.assertRaises(ValueError):
                scan_server_batch_dir(root, subdir="../outside")


if __name__ == "__main__":
    unittest.main()
