import importlib.util
import io
import json
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
import zipfile
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.omr_engine import (
    OMREngineError,
    SerialJobQueue,
    _NO_PROXY_OPENER,
    _encode_multipart,
    call_omr_recognize_images,
    call_omr_recognize_pdf_page,
    check_omr_service_health,
    get_backend_omr_logs,
    merge_musicxml_pages,
    record_omr_log,
)
from app.omr_preprocess import (
    PreprocessConfig,
    apply_staff_band_mask,
    clean_rgb_bytes_to_mask,
    detect_staff_bands_from_mask,
    strip_outer_dark_borders,
)


class TestOMRPreprocess(unittest.TestCase):
    def test_clean_rgb_strips_color_and_watermark_keeps_black_ink(self):
        # 4x1 image: [black ink, orange annotation, light-gray watermark, white bg]
        pixels = bytes([
            15, 15, 15,      # dark neutral ink -> KEEP (0)
            240, 120, 30,    # orange annotation -> REMOVE (255)
            215, 215, 215,   # light-gray watermark -> REMOVE (255)
            255, 255, 255,   # white background -> 255
        ])
        mask, kept, rem_color, rem_wm = clean_rgb_bytes_to_mask(pixels, 4, 1)
        self.assertEqual(list(mask), [0, 255, 255, 255])
        self.assertEqual(kept, 1)
        self.assertEqual(rem_color, 1)
        self.assertEqual(rem_wm, 1)

    def test_strip_outer_dark_borders(self):
        # 20x10 mask with 2 solid black columns on each side and white center
        w, h = 20, 10
        mask = bytearray([255]) * (w * h)
        for y in range(h):
            for x in (0, 1, 18, 19):
                mask[y * w + x] = 0
        # Add one dark pixel in the middle that must NOT be stripped
        mask[5 * w + 10] = 0

        removed = strip_outer_dark_borders(mask, w, h, max_border_fraction=0.15)
        self.assertEqual(removed, 4)
        self.assertEqual(mask[0], 255)
        self.assertEqual(mask[19], 255)
        self.assertEqual(mask[5 * w + 10], 0)

    def test_detect_staff_bands_and_mask_jianpu(self):
        # Synthetic 100x200 page with one 5-line grand staff at y=30..70 and short Jianpu noise at y=130..145
        w, h = 100, 200
        mask = bytearray([255]) * (w * h)
        for y in (30, 34, 38, 42, 46, 56, 60, 64, 68, 72):
            for x in range(10, 90):
                mask[y * w + x] = 0
        # Short Jianpu digits (below staff_line_row_ratio=0.28)
        for y in (130, 134, 138):
            for x in range(40, 50):
                mask[y * w + x] = 0

        cfg = PreprocessConfig(pad_top_ratio=0.02, pad_bottom_ratio=0.02)
        bands = detect_staff_bands_from_mask(mask, w, h, config=cfg)
        self.assertEqual(len(bands), 1)
        y0, y1 = bands[0]
        self.assertLessEqual(y0, 30)
        self.assertGreaterEqual(y1, 72)

        apply_staff_band_mask(mask, w, h, bands)
        # Staff ink preserved, Jianpu noise wiped out
        self.assertEqual(mask[30 * w + 20], 0)
        self.assertEqual(mask[130 * w + 45], 255)


class TestOMREngineAdapter(unittest.TestCase):
    def test_health_unconfigured(self):
        info = check_omr_service_health(None)
        self.assertFalse(info["configured"])
        self.assertFalse(info["available"])

    def test_encode_multipart_and_recognize_json_response(self):
        body, ctype = _encode_multipart([("files", "p1.png", b"\x89PNG", "image/png")])
        self.assertIn("multipart/form-data; boundary=", ctype)
        self.assertIn(b"filename=\"p1.png\"", body)
        self.assertIn(b"\x89PNG", body)

        fake_xml = "<score-partwise><part id='P1'><measure number='1'/></part></score-partwise>"
        fake_resp = mock.MagicMock()
        fake_resp.headers = {"Content-Type": "application/json"}
        fake_resp.read.return_value = json.dumps({"engine": "homr-v1", "musicxml": fake_xml}).encode("utf-8")
        fake_resp.__enter__.return_value = fake_resp
        fake_resp.__exit__.return_value = False

        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "clean-001.png"
            p.write_bytes(b"\x89PNG\r\n\x1a\n")
            with mock.patch("app.omr_engine._open_omr_request", return_value=fake_resp):
                xml_bytes, engine = call_omr_recognize_images("http://omr:8090", [p])
        self.assertEqual(engine, "homr-v1")
        self.assertIn(b"<score-partwise>", xml_bytes)

    def test_recognize_requires_service_url_and_images(self):
        with self.assertRaises(OMREngineError):
            call_omr_recognize_images("", [])

    def test_no_proxy_opener_has_empty_proxies(self):
        # Python's build_opener(ProxyHandler({})) drops the default env-proxy handler completely
        proxy_handlers = [
            h for h in _NO_PROXY_OPENER.handlers if isinstance(h, urllib.request.ProxyHandler)
        ]
        self.assertEqual(proxy_handlers, [])

    def test_call_omr_recognize_pdf_page_and_merge_musicxml(self):
        p1_xml = '<score-partwise><part id="P1"><measure number="1"/><measure number="2"/></part></score-partwise>'
        p2_xml = '<score-partwise><part id="P1"><measure number="1"/></part></score-partwise>'

        def make_resp(payload: dict):
            resp = mock.MagicMock()
            resp.read.return_value = json.dumps(payload).encode("utf-8")
            resp.__enter__.return_value = resp
            resp.__exit__.return_value = False
            return resp

        empty_details: list[str] = []
        with tempfile.TemporaryDirectory() as tmp:
            pdf = Path(tmp) / "score.pdf"
            pdf.write_bytes(b"%PDF-1.4\n%%EOF\n")
            with mock.patch(
                "app.omr_engine._open_omr_request",
                side_effect=[
                    make_resp({"engine": "homr-v1", "page": 1, "empty": False, "musicxml": p1_xml, "used_fallback": True}),
                    make_resp({"engine": "homr-v1", "page": 2, "empty": True, "musicxml": "", "detail": "Found 0 staffs | No staffs found"}),
                    make_resp({"engine": "homr-v1", "page": 3, "empty": False, "musicxml": p2_xml}),
                ],
            ) as mocked_open:
                xml1, eng1 = call_omr_recognize_pdf_page("http://omr:8090", pdf, 1, empty_details=empty_details)
                xml2, eng2 = call_omr_recognize_pdf_page("http://omr:8090", pdf, 2, empty_details=empty_details)
                xml3, eng3 = call_omr_recognize_pdf_page("http://omr:8090", pdf, 3, empty_details=empty_details)

        self.assertEqual(eng1, "homr-v1")
        self.assertEqual(eng2, "homr-v1")
        self.assertEqual(eng3, "homr-v1")
        self.assertIsNotNone(xml1)
        self.assertIsNone(xml2)
        self.assertIsNotNone(xml3)
        self.assertEqual(empty_details, ["第 2 页: Found 0 staffs | No staffs found"])
        recent_logs = "\n".join(get_backend_omr_logs(tail=30))
        self.assertIn("Found 0 staffs | No staffs found", recent_logs)
        self.assertIn("[原图回退]", recent_logs)
        self.assertIn("page=1", mocked_open.call_args_list[0].args[0].full_url)
        self.assertIn("page=3", mocked_open.call_args_list[2].args[0].full_url)

        merged = merge_musicxml_pages([xml1, xml3]).decode("utf-8")
        self.assertIn('number="1"', merged)
        self.assertIn('number="2"', merged)
        self.assertIn('number="3"', merged)
        self.assertIn('new-page="yes"', merged)

    def test_serial_job_queue_runs_strictly_sequentially_and_deduplicates(self):
        lock = threading.Lock()
        active = 0
        max_active = 0
        executed: list[int] = []

        def handler(job_id: int) -> None:
            nonlocal active, max_active
            with lock:
                active += 1
                if active > max_active:
                    max_active = active
            try:
                time.sleep(0.02)
                with lock:
                    executed.append(job_id)
                if job_id == 20:
                    raise RuntimeError("boom on job 20")
            finally:
                with lock:
                    active -= 1

        q = SerialJobQueue(handler)
        added = q.enqueue_many([10, 20, 10, 30])
        self.assertEqual(added, 3)
        q.wait_idle(timeout=5.0)

        self.assertEqual(max_active, 1)
        self.assertEqual(executed, [10, 20, 30])

    def _load_omr_server_module(self, mod_name: str):
        server_path = Path(__file__).resolve().parents[2] / "omr-service" / "server.py"
        spec = importlib.util.spec_from_file_location(mod_name, server_path)
        self.assertIsNotNone(spec)
        self.assertIsNotNone(spec.loader)
        server_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(server_mod)
        return server_mod

    def test_omr_server_invokes_homr_without_output_dir_and_skips_empty_page(self):
        server_mod = self._load_omr_server_module("piano_omr_server_test")
        recorded_cmds: list[list[str]] = []

        def fake_popen(cmd, **_kwargs):
            recorded_cmds.append(list(cmd))
            img_path = Path(cmd[-1])
            proc = mock.MagicMock()
            if img_path.name == "page-1.png":
                proc.stdout = io.StringIO("No staffs found on any page\n")
                proc.wait.return_value = 2
                proc.returncode = 2
                return proc
            img_path.with_suffix(".musicxml").write_text(
                '<score-partwise><part id="P1"><measure number="1"/></part></score-partwise>',
                encoding="utf-8",
            )
            proc.stdout = io.StringIO("Finished page-2.png\n")
            proc.wait.return_value = 0
            proc.returncode = 0
            return proc

        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            p1 = work / "page-1.png"
            p2 = work / "page-2.png"
            p1.write_bytes(b"\x89PNG\r\n\x1a\n")
            p2.write_bytes(b"\x89PNG\r\n\x1a\n")

            with (
                mock.patch.object(server_mod.shutil, "which", return_value="/usr/local/bin/homr"),
                mock.patch.object(server_mod, "_has_onnxruntime", return_value=True),
                mock.patch.object(server_mod, "_ensure_models_ready_or_raise", return_value=None),
                mock.patch.object(server_mod.subprocess, "Popen", side_effect=fake_popen),
            ):
                xml_text = server_mod._run_homr_on_images([p1, p2], work)

        self.assertEqual(len(recorded_cmds), 2)
        for cmd in recorded_cmds:
            self.assertNotIn("--output-dir", cmd)
            self.assertIn("--no-title", cmd)
        self.assertIn("<score-partwise>", xml_text)
        self.assertIn('<measure number="1"', xml_text)
        logs_joined = "\n".join(server_mod._get_logs(50))
        self.assertIn("Finished page-2.png", logs_joined)

    def test_omr_server_render_and_recognize_page_sync(self):
        server_mod = self._load_omr_server_module("piano_omr_server_page_test")
        pdftoppm_cmds: list[list[str]] = []

        def fake_run(cmd, **_kwargs):
            proc = mock.MagicMock()
            proc.returncode = 0
            proc.stdout = ""
            proc.stderr = ""
            if cmd[0] == "pdftoppm":
                pdftoppm_cmds.append(list(cmd))
                prefix = Path(cmd[-1])
                (prefix.parent / "page-2.png").write_bytes(b"\x89PNG\r\n\x1a\n")
            return proc

        def fake_popen(cmd, **_kwargs):
            img_path = Path(cmd[-1])
            img_path.with_suffix(".musicxml").write_text(
                '<score-partwise><part id="P1"><measure number="1"/></part></score-partwise>',
                encoding="utf-8",
            )
            proc = mock.MagicMock()
            proc.stdout = io.StringIO("homr page-2 done\n")
            proc.wait.return_value = 0
            proc.returncode = 0
            return proc

        def fake_clean(_src: Path, dst: Path) -> None:
            dst.write_bytes(b"\x89PNG\r\n\x1a\n")

        with (
            mock.patch.object(server_mod.shutil, "which", side_effect=lambda name: f"/usr/local/bin/{name}"),
            mock.patch.object(server_mod, "_has_onnxruntime", return_value=True),
            mock.patch.object(server_mod, "_ensure_models_ready_or_raise", return_value=None),
            mock.patch.object(server_mod, "_clean_score_image", side_effect=fake_clean),
            mock.patch.object(server_mod.subprocess, "run", side_effect=fake_run),
            mock.patch.object(server_mod.subprocess, "Popen", side_effect=fake_popen),
        ):
            res = server_mod._render_and_recognize_pdf_page_sync(b"%PDF-1.4\n%%EOF\n", 2)

        self.assertEqual(pdftoppm_cmds[0][pdftoppm_cmds[0].index("-r") + 1], "300")
        self.assertEqual(res["engine"], "homr-v1")
        self.assertEqual(res["page"], 2)
        self.assertFalse(res["empty"])
        self.assertIn("<score-partwise>", str(res["musicxml"]))

    def test_omr_server_soft_gray_clean_isolates_staves_and_guards_tinted_scans(self):
        from PIL import Image

        server_mod = self._load_omr_server_module("piano_omr_server_clean_test")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # 1) Dual-notation page: anti-aliased gray 5-line grand staff, orange text, and Jianpu block
            w, h = 120, 240
            src1 = root / "dual.png"
            dst1 = root / "dual_clean.png"
            img1 = Image.new("RGB", (w, h), (255, 255, 255))
            px1 = img1.load()
            # Anti-aliased neutral gray grand staff (lum=195 should be preserved softly, not erased/binarized)
            for y in (40, 44, 48, 52, 56, 66, 70, 74, 78, 82):
                for x in range(10, 110):
                    px1[x, y] = (195, 195, 195)
            # Orange annotation near top (should be stripped to white)
            for x in range(20, 50):
                px1[x, 15] = (240, 120, 20)
            # Dense black Jianpu digits below staff (should be masked out outside 5-line bands)
            for y in (150, 154, 158):
                for x in range(30, 60):
                    px1[x, y] = (20, 20, 20)
            img1.save(src1, format="PNG")

            stats1 = server_mod._clean_score_image(src1, dst1)
            self.assertEqual(stats1["mode"], "soft-gray")
            self.assertFalse(stats1["chroma_bypassed"])
            self.assertTrue(stats1["isolated_staves"])
            self.assertEqual(len(stats1["staff_bands"]), 1)

            with Image.open(dst1) as cleaned1:
                self.assertEqual(cleaned1.mode, "L")
                # Soft anti-aliased gray preserved (not hard 0)
                self.assertEqual(cleaned1.getpixel((50, 40)), 195)
                # Orange text stripped
                self.assertEqual(cleaned1.getpixel((30, 15)), 255)
                # Jianpu masked out
                self.assertEqual(cleaned1.getpixel((40, 150)), 255)

            # 2) Tinted/sepia scan: chroma safety guard should preserve dark sepia strokes
            src2 = root / "sepia.png"
            dst2 = root / "sepia_clean.png"
            img2 = Image.new("RGB", (60, 60), (245, 235, 210))
            px2 = img2.load()
            for y in range(20, 40):
                for x in range(10, 50):
                    px2[x, y] = (120, 80, 30)  # chroma = 90 > 42, lum < 120
            img2.save(src2, format="PNG")

            stats2 = server_mod._clean_score_image(src2, dst2)
            self.assertTrue(stats2["chroma_bypassed"])
            with Image.open(dst2) as cleaned2:
                self.assertLess(cleaned2.getpixel((30, 30)), 150)

    def test_omr_server_page_raw_fallback_and_detail_reporting(self):
        server_mod = self._load_omr_server_module("piano_omr_server_fallback_test")

        def fake_run(cmd, **_kwargs):
            proc = mock.MagicMock()
            proc.returncode = 0
            proc.stdout = ""
            proc.stderr = ""
            if cmd[0] == "pdftoppm":
                prefix = Path(cmd[-1])
                (prefix.parent / "page-1.png").write_bytes(b"\x89PNG\r\n\x1a\n")
            return proc

        def fake_clean(_src: Path, dst: Path):
            dst.write_bytes(b"\x89PNG\r\n\x1a\n")
            return {"staff_bands": [[10, 80]], "raw_dark_ratio": 0.08, "isolated_staves": True}

        # Case A: Pass 1 empty -> Pass 2 raw succeeds
        calls_a: list[str] = []

        def fake_popen_succeeds_on_raw(cmd, **_kwargs):
            img_path = Path(cmd[-1])
            calls_a.append(img_path.name)
            proc = mock.MagicMock()
            if img_path.name.startswith("raw-"):
                img_path.with_suffix(".musicxml").write_text(
                    '<score-partwise><part id="P1"><measure number="1"/></part></score-partwise>',
                    encoding="utf-8",
                )
                proc.stdout = io.StringIO("Found 2 staffs\nFinished raw\n")
                proc.wait.return_value = 0
                proc.returncode = 0
            else:
                proc.stdout = io.StringIO("Found 0 noteheads\nNo staffs found\n")
                proc.wait.return_value = 2
                proc.returncode = 2
            return proc

        with (
            mock.patch.object(server_mod.shutil, "which", side_effect=lambda name: f"/usr/local/bin/{name}"),
            mock.patch.object(server_mod, "_has_onnxruntime", return_value=True),
            mock.patch.object(server_mod, "_ensure_models_ready_or_raise", return_value=None),
            mock.patch.object(server_mod, "_clean_score_image", side_effect=fake_clean),
            mock.patch.object(server_mod.subprocess, "run", side_effect=fake_run),
            mock.patch.object(server_mod.subprocess, "Popen", side_effect=fake_popen_succeeds_on_raw),
        ):
            res_a = server_mod._render_and_recognize_pdf_page_sync(b"%PDF-1.4\n%%EOF\n", 1)

        self.assertEqual(calls_a, ["page-1.png", "raw-page-1.png"])
        self.assertFalse(res_a["empty"])
        self.assertTrue(res_a.get("used_fallback"))
        self.assertIn("<score-partwise>", str(res_a["musicxml"]))

        # Case B: Both passes empty -> returns detail with both summaries
        def fake_popen_both_empty(cmd, **_kwargs):
            proc = mock.MagicMock()
            if Path(cmd[-1]).name.startswith("raw-"):
                proc.stdout = io.StringIO("Segnet Inference time: 1.2s\nNo staffs found\n")
            else:
                proc.stdout = io.StringIO("Found 12 staff line fragments\nNo staffs found\n")
            proc.wait.return_value = 2
            proc.returncode = 2
            return proc

        with (
            mock.patch.object(server_mod.shutil, "which", side_effect=lambda name: f"/usr/local/bin/{name}"),
            mock.patch.object(server_mod, "_has_onnxruntime", return_value=True),
            mock.patch.object(server_mod, "_ensure_models_ready_or_raise", return_value=None),
            mock.patch.object(server_mod, "_clean_score_image", side_effect=fake_clean),
            mock.patch.object(server_mod.subprocess, "run", side_effect=fake_run),
            mock.patch.object(server_mod.subprocess, "Popen", side_effect=fake_popen_both_empty),
        ):
            res_b = server_mod._render_and_recognize_pdf_page_sync(b"%PDF-1.4\n%%EOF\n", 1)

        self.assertTrue(res_b["empty"])
        self.assertIn("预处理图:", str(res_b["detail"]))
        self.assertIn("原图回退:", str(res_b["detail"]))
        self.assertIn("Found 12 staff line fragments", str(res_b["detail"]))
        self.assertIn("Segnet Inference time: 1.2s", str(res_b["detail"]))

    def test_omr_server_model_store_auto_extracts_zip_and_symlinks(self):
        server_mod = self._load_omr_server_module("piano_omr_server_models_test")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            models_dir = root / "models"
            site_dir = root / "site" / "homr" / "seg"
            models_dir.mkdir(parents=True)
            target_path = site_dir / "fake_model.onnx"
            zip_path = models_dir / "fake_model.zip"
            with zipfile.ZipFile(zip_path, "w") as zf:
                zf.writestr("nested/fake_model.onnx", b"ONNX-FAKE-WEIGHTS")

            fake_targets = [("fake", target_path, "https://example.com/fake_model.zip")]
            with mock.patch.object(server_mod, "_discover_homr_model_targets", return_value=fake_targets):
                st = server_mod.sync_models_from_store(models_dir=models_dir, download_missing=False)

            persist_path = models_dir / "fake_model.onnx"
            self.assertTrue(st["models_ready"])
            self.assertEqual(st["models_present"], 1)
            self.assertEqual(st["models_total"], 1)
            self.assertTrue(persist_path.exists())
            self.assertEqual(persist_path.read_bytes(), b"ONNX-FAKE-WEIGHTS")
            self.assertTrue(target_path.is_symlink())
            self.assertEqual(target_path.resolve(), persist_path.resolve())

    def test_backend_omr_log_ring_buffer(self):
        marker = f"unit-test-omr-log-{time.time_ns()}"
        record_omr_log(marker)
        logs = get_backend_omr_logs(tail=50)
        self.assertTrue(any(marker in line for line in logs))

    def test_serial_job_queue_cancellation(self):
        started = threading.Event()
        release = threading.Event()
        executed: list[int] = []

        def handler(job_id: int) -> None:
            executed.append(job_id)
            if job_id == 1:
                started.set()
                release.wait(timeout=3.0)

        q = SerialJobQueue(handler)
        q.enqueue_many([1, 2, 3, 4])
        self.assertTrue(started.wait(timeout=2.0))

        # Cancel queued job 2 and active job 1
        res_single = q.cancel_jobs([1, 2])
        self.assertTrue(res_single["hit_active"])
        self.assertTrue(q.is_cancelled(1))
        self.assertIn(2, res_single["cancelled_ids"])

        # Cancel remaining queued jobs (3, 4)
        res_all = q.cancel_all()
        self.assertTrue(3 in res_all["cancelled_ids"] and 4 in res_all["cancelled_ids"])

        release.set()
        q.wait_idle(timeout=3.0)
        self.assertEqual(executed, [1])
        self.assertEqual(q.get_snapshot()["queued_count"], 0)

    def test_omr_server_adaptive_margin_stops_before_jianpu_above(self):
        server_mod = self._load_omr_server_module("piano_omr_server_margin_test")
        w, h = 400, 1000
        row_counts = [0] * h
        # Dense Jianpu block above (y=530..545)
        for y in range(530, 546):
            row_counts[y] = 160
        # Whitespace gap y=546..584 (39 quiet rows)
        # 5-line staff at y=585, 595, 605, 615, 625
        for y in (585, 595, 605, 615, 625):
            row_counts[y] = 320
        # Faint 8va/ledger ink slightly above base_pad_top (32px -> 553..565)
        for y in range(550, 566):
            row_counts[y] = 18

        bands = server_mod._detect_five_line_staff_bands(row_counts, w, h)
        self.assertEqual(len(bands), 1)
        y0, y1 = bands[0]
        # Expanded past base_pad_top (585 - 32 = 553) to capture 8va ink at y=550,
        # while stopping inside the gap strictly below Jianpu at y=545
        self.assertLessEqual(y0, 550)
        self.assertGreater(y0, 545)
        self.assertGreaterEqual(y1, 625 + 28)

    def test_omr_server_quality_guard_adopts_better_raw_musicxml(self):
        server_mod = self._load_omr_server_module("piano_omr_server_quality_test")
        degraded_xml = (
            '<score-partwise><part id="P1">'
            '<measure number="1"><note><pitch><step>C</step><octave>4</octave></pitch><staff>1</staff></note>'
            '<note><pitch><step>G</step><octave>2</octave></pitch><staff>2</staff></note></measure>'
            '<measure number="2"><print new-system="yes"/>'
            '<note><pitch><step>B</step><octave>4</octave></pitch><staff>1</staff></note>'
            '<note><rest/><staff>1</staff></note></measure>'
            '<measure number="3"><note><rest measure="yes"/><staff>1</staff></note></measure>'
            '</part></score-partwise>'
        )
        rich_xml = (
            '<score-partwise><part id="P1">'
            '<measure number="1"><note><pitch><step>C</step><octave>4</octave></pitch><staff>1</staff></note>'
            '<note><pitch><step>G</step><octave>2</octave></pitch><staff>2</staff></note></measure>'
            '<measure number="2"><print new-system="yes"/>'
            '<note><pitch><step>C</step><octave>5</octave></pitch><staff>1</staff></note>'
            '<note><pitch><step>D</step><octave>5</octave></pitch><staff>1</staff></note>'
            '<note><pitch><step>F</step><octave>5</octave></pitch><staff>1</staff></note>'
            '<note><pitch><step>G</step><octave>3</octave></pitch><staff>2</staff></note></measure>'
            '<measure number="3"><note><pitch><step>G</step><octave>6</octave></pitch><staff>1</staff></note>'
            '<note><pitch><step>G</step><octave>3</octave></pitch><staff>2</staff></note></measure>'
            '</part></score-partwise>'
        )
        q1 = server_mod._assess_musicxml_quality(degraded_xml)
        q2 = server_mod._assess_musicxml_quality(rich_xml)
        self.assertTrue(q1["degraded"])
        self.assertFalse(q2["degraded"])

        def fake_run(cmd, **_kwargs):
            proc = mock.MagicMock()
            proc.returncode = 0
            proc.stdout = ""
            proc.stderr = ""
            if cmd[0] == "pdftoppm":
                prefix = Path(cmd[-1])
                (prefix.parent / "page-2.png").write_bytes(b"\x89PNG\r\n\x1a\n")
            return proc

        def fake_clean(_src: Path, dst: Path):
            dst.write_bytes(b"\x89PNG\r\n\x1a\n")
            return {"staff_bands": [[10, 80]], "raw_dark_ratio": 0.08, "isolated_staves": True}

        def fake_popen(cmd, **_kwargs):
            img_path = Path(cmd[-1])
            xml_body = rich_xml if img_path.name.startswith("raw-") else degraded_xml
            img_path.with_suffix(".musicxml").write_text(xml_body, encoding="utf-8")
            proc = mock.MagicMock()
            proc.stdout = io.StringIO("Finished\n")
            proc.wait.return_value = 0
            proc.returncode = 0
            proc.poll.return_value = 0
            return proc

        with (
            mock.patch.object(server_mod.shutil, "which", side_effect=lambda name: f"/usr/local/bin/{name}"),
            mock.patch.object(server_mod, "_has_onnxruntime", return_value=True),
            mock.patch.object(server_mod, "_ensure_models_ready_or_raise", return_value=None),
            mock.patch.object(server_mod, "_clean_score_image", side_effect=fake_clean),
            mock.patch.object(server_mod.subprocess, "run", side_effect=fake_run),
            mock.patch.object(server_mod.subprocess, "Popen", side_effect=fake_popen),
        ):
            res = server_mod._render_and_recognize_pdf_page_sync(b"%PDF-1.4\n%%EOF\n", 2)

        self.assertFalse(res["empty"])
        self.assertTrue(res.get("used_fallback"))
        self.assertIn("<step>D</step>", str(res["musicxml"]))

    def test_omr_server_cancel_active_task_kills_popen(self):
        server_mod = self._load_omr_server_module("piano_omr_server_cancel_test")
        server_mod._reset_cancel_flag()
        proc_started = threading.Event()
        killed_event = threading.Event()

        class FakeProc:
            def __init__(self):
                self.stdout = io.StringIO("Working...\n")
                self.returncode = None

            def poll(self):
                return self.returncode

            def kill(self):
                self.returncode = -9
                killed_event.set()

            def wait(self, timeout=None):
                proc_started.set()
                killed_event.wait(timeout=timeout or 3.0)
                return self.returncode if self.returncode is not None else -9

        result_holder: dict[str, object] = {}

        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            img = work / "page-1.png"
            img.write_bytes(b"\x89PNG\r\n\x1a\n")

            def runner():
                try:
                    server_mod._run_homr_single_image(img, work, "/usr/local/bin/homr")
                except Exception as exc:
                    result_holder["exc"] = exc

            with mock.patch.object(server_mod.subprocess, "Popen", return_value=FakeProc()):
                t = threading.Thread(target=runner)
                t.start()
                self.assertTrue(proc_started.wait(timeout=2.0))
                cancel_res = server_mod.cancel_active_task()
                t.join(timeout=3.0)

        self.assertTrue(cancel_res["ok"])
        self.assertTrue(cancel_res["killed_active_process"])
        self.assertIsInstance(result_holder.get("exc"), server_mod.OMRCancelledError)

    def test_omr_preprocess_rejects_irregular_text_block_and_accepts_staff(self):
        w, h = 120, 240
        mask = bytearray([255]) * (w * h)
        # Irregular 4-line block at top (gaps: 4, 18, 5 -> ratio > 1.85)
        for y in (10, 14, 32, 37):
            for x in range(15, 105):
                mask[y * w + x] = 0
        # Regular 5-line grand staff lower down
        for y in (100, 104, 108, 112, 116, 126, 130, 134, 138, 142):
            for x in range(15, 105):
                mask[y * w + x] = 0
        bands = detect_staff_bands_from_mask(mask, w, h)
        self.assertEqual(len(bands), 1)
        self.assertGreaterEqual(bands[0][0], 80)

    def test_omr_server_stops_at_whitespace_past_base_pad_top(self):
        server_mod = self._load_omr_server_module("piano_omr_server_ws_stop_test")
        w, h = 400, 1000
        row_counts = [0] * h
        # Upper-right commentary text separated from staff by whitespace gap (y=80..108)
        for y in range(80, 109):
            row_counts[y] = 28  # 7% width
        # Whitespace gap y=109..141 (33 quiet rows)
        # 5-line staff starts at y=142
        for y in (142, 150, 158, 166, 174):
            row_counts[y] = 300
        bands = server_mod._detect_five_line_staff_bands(row_counts, w, h)
        self.assertEqual(len(bands), 1)
        y0, _y1 = bands[0]
        # Must NOT expand all the way into y=80..108 commentary text!
        self.assertGreater(y0, 108)

    def test_audiveris_soft_clean_strips_orange_copyright_and_jianpu(self):
        from PIL import Image

        server_path = Path(__file__).resolve().parents[2] / "audiveris-service" / "server.py"
        spec = importlib.util.spec_from_file_location("piano_audiveris_server_clean_test", server_path)
        self.assertIsNotNone(spec)
        self.assertIsNotNone(spec.loader)
        aud_mod = importlib.util.module_from_spec(spec)
        try:
            spec.loader.exec_module(aud_mod)
        except ModuleNotFoundError:
            self.skipTest("fastapi not installed in host python")

        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "page.png"
            dst = Path(tmp) / "clean.png"
            w, h = 200, 400
            img = Image.new("RGB", (w, h), (255, 255, 255))
            px = img.load()
            # Top-right gray copyright text
            for x in range(150, 195):
                px[x, 10] = (140, 140, 140)
            # Orange commentary above staff
            for x in range(70, 180):
                px[x, 40] = (235, 130, 30)
            # Regular 5-line staff at y=90..122
            for y in (90, 98, 106, 114, 122):
                for x in range(20, 180):
                    px[x, y] = (30, 30, 30)
            # Jianpu digits below staff at y=220..235
            for y in (220, 226, 232):
                for x in range(50, 110):
                    px[x, y] = (20, 20, 20)
            img.save(src, format="PNG")

            aud_mod._soft_clean_image(src, dst)
            with Image.open(dst) as cleaned:
                self.assertEqual(cleaned.getpixel((170, 10)), 255)   # copyright masked out
                self.assertEqual(cleaned.getpixel((120, 40)), 255)   # orange text stripped
                self.assertEqual(cleaned.getpixel((100, 90)), 30)    # staff preserved
                self.assertEqual(cleaned.getpixel((80, 226)), 255)   # jianpu masked out


if __name__ == "__main__":
    unittest.main()
