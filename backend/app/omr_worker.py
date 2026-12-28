"""
Asynchronous alignment pack builder & containerized OMR job runner.

Phase 2: Compiles bound .mid/.musicxml/.mxl/.json alignment tracks into
         80 ms 12-dim L2-normalized Chroma + Onset + Page Anchor JSON packs
         (`settings.align_dir / f"score_{score.id}.align.json"`).
Phase 3 (P2): When no alignment track is bound (or retry is requested with OMR
         service configured), runs dual-notation preprocessing (strips colored
         teaching annotations, watermarks, and Jianpu lines) and delegates to
         the optional `omr-service` HTTP container (`PIANO_OMR_SERVICE_URL`)
         to produce MusicXML and feed it straight into `build_alignment_pack`.
"""
from __future__ import annotations

import json
import time
import uuid
from pathlib import Path

from .align_builder import build_alignment_pack
from .config import settings
from .database import SessionLocal
from .models import OMRJob, Score
from .omr_engine import (
    OMREngineError,
    OMRNotFoundError,
    SerialJobQueue,
    call_omr_recognize_images,
    call_omr_recognize_pdf,
    call_omr_recognize_pdf_page,
    has_pdftoppm,
    merge_musicxml_pages,
    record_omr_log,
    render_pdf_to_pngs,
)
from .omr_preprocess import preprocess_teaching_score_image


def run_omr_pipeline(job_id: int) -> None:
    db = SessionLocal()
    job_started = time.monotonic()
    try:
        job = db.query(OMRJob).filter(OMRJob.id == job_id).first()
        if not job:
            return
        score = db.query(Score).filter(Score.id == job.score_id).first()
        if not score:
            return

        job.status = "processing"
        job.progress = 20
        score.omr_status = "processing"
        if score.align_filename:
            score.omr_message = "正在解析对齐轨并生成 12 维 Chroma 特征包..."
        elif settings.omr_service_url:
            score.omr_message = "正在执行教学双谱去色预处理并调用 OMR 识别..."
        else:
            score.omr_message = "正在检查扫描页面..."
        db.commit()

        # 1. If an alignment track is already bound, compile it directly (Phase 2 fast path)
        if score.align_filename:
            record_omr_log(
                f"Job #{job.id} (score #{score.id}《{score.title}》) 编译已绑定对齐轨 {score.align_filename}"
            )
            source_path = settings.align_dir / score.align_filename
            if not source_path.exists():
                raise FileNotFoundError(f"对齐轨文件缺失: {score.align_filename}")

            pack = build_alignment_pack(
                source_path=source_path,
                score_id=score.id,
                page_count=max(1, score.page_count or 1),
            )
            pack_path = settings.align_dir / f"score_{score.id}.align.json"
            pack_path.write_text(json.dumps(pack, ensure_ascii=False), encoding="utf-8")

            job.engine = "align-v2"
            job.progress = 100
            job.status = "ready"
            score.omr_status = "ready"
            score.omr_message = f"对齐特征包已就绪（共 {pack['total_measures']} 小节）"
            db.commit()
            record_omr_log(
                f"Job #{job.id} 对齐轨编译完成: {pack['total_measures']} 小节 ({time.monotonic() - job_started:.1f}s)"
            )
            return

        # 2. If no alignment track is bound, run Phase 3 OMR when service URL is configured
        service_url = (settings.omr_service_url or "").strip()
        if service_url:
            pdf_path = settings.pdf_dir / score.pdf_filename
            if not pdf_path.exists():
                raise FileNotFoundError(f"PDF 文件缺失: {score.pdf_filename}")

            max_pages = max(1, min(20, score.page_count or 1))
            record_omr_log(
                f"Job #{job.id} 启动 OMR: score #{score.id}《{score.title}》, "
                f"pages={score.page_count or 1} (处理前 {max_pages} 页), "
                f"url={service_url}, timeout={settings.omr_timeout_sec}s"
            )

            work_dir = settings.omr_work_dir / f"score_{score.id}"
            raw_dir = work_dir / "raw"
            clean_dir = work_dir / "clean"
            clean_paths: list[Path] = []
            stats_list: list[dict] = []

            if has_pdftoppm():
                raw_pngs = render_pdf_to_pngs(
                    pdf_path,
                    raw_dir,
                    dpi=220,
                    max_pages=max_pages,
                )
                for idx, raw_png in enumerate(raw_pngs, start=1):
                    out_png = clean_dir / f"page-{idx:03d}.png"
                    st = preprocess_teaching_score_image(raw_png, out_png)
                    clean_paths.append(out_png)
                    stats_list.append(st.to_dict())

                job.progress = 55
                score.omr_message = f"已完成 {len(clean_paths)} 页去色/裁谱预处理，正在识别音符..."
                db.commit()

                musicxml_bytes, engine_name = call_omr_recognize_images(
                    service_url,
                    clean_paths,
                    timeout_sec=settings.omr_timeout_sec,
                )
            else:
                page_xmls: list[bytes] = []
                empty_details: list[str] = []
                engine_name = "homr-v1"
                fell_back_to_whole_pdf = False
                for page_num in range(1, max_pages + 1):
                    job.progress = 20 + int((page_num - 1) * 70 / max_pages)
                    score.omr_message = f"正在识别第 {page_num}/{max_pages} 页（Homr）..."
                    db.commit()
                    t_page = time.monotonic()
                    try:
                        xml_bytes, engine_name = call_omr_recognize_pdf_page(
                            service_url,
                            pdf_path,
                            page_num,
                            timeout_sec=settings.omr_timeout_sec,
                            empty_details=empty_details,
                        )
                    except OMRNotFoundError:
                        if page_num == 1:
                            record_omr_log(
                                f"Job #{job.id} OMR 容器不支持单页接口，回退整份 PDF 接口",
                                level="warning",
                            )
                            score.omr_message = "正在提交 PDF 至 OMR 容器进行渲染与识别..."
                            db.commit()
                            musicxml_bytes, engine_name = call_omr_recognize_pdf(
                                service_url,
                                pdf_path,
                                timeout_sec=settings.omr_timeout_sec,
                            )
                            fell_back_to_whole_pdf = True
                            break
                        raise
                    dt_page = time.monotonic() - t_page
                    if xml_bytes is not None:
                        page_xmls.append(xml_bytes)
                        record_omr_log(
                            f"Job #{job.id} 第 {page_num}/{max_pages} 页完成 ({len(xml_bytes)} B, {dt_page:.1f}s)"
                        )
                    else:
                        record_omr_log(
                            f"Job #{job.id} 第 {page_num}/{max_pages} 页为空页已跳过 ({dt_page:.1f}s)"
                        )

                if not fell_back_to_whole_pdf:
                    if not page_xmls:
                        summary = "; ".join(empty_details[:2])[:320]
                        hint = (
                            f"可在管理面板切换「OMR 容器日志」查看详情；{summary}"
                            if summary
                            else "可在管理面板切换「OMR 容器日志」查看详情"
                        )
                        raise OMREngineError(f"所有页面均未检测到有效五线谱，无法生成 MusicXML（{hint}）")
                    musicxml_bytes = merge_musicxml_pages(page_xmls)
                    record_omr_log(
                        f"Job #{job.id} 已合并 {len(page_xmls)} 页 MusicXML ({len(musicxml_bytes)} B)"
                    )

            settings.align_dir.mkdir(parents=True, exist_ok=True)
            align_filename = f"{uuid.uuid4().hex}.musicxml"
            align_path = settings.align_dir / align_filename
            align_path.write_bytes(musicxml_bytes)

            pack = build_alignment_pack(
                source_path=align_path,
                score_id=score.id,
                page_count=max(1, score.page_count or 1),
            )
            pack_path = settings.align_dir / f"score_{score.id}.align.json"
            pack_path.write_text(json.dumps(pack, ensure_ascii=False), encoding="utf-8")

            score.align_filename = align_filename
            job.engine = engine_name
            job.progress = 100
            job.status = "ready"
            score.omr_status = "ready"
            score.omr_message = f"OMR 自动识别完成（{engine_name}，共 {pack['total_measures']} 小节）"
            db.commit()
            record_omr_log(
                f"Job #{job.id} 成功: {engine_name}, {pack['total_measures']} 小节, "
                f"总耗时 {time.monotonic() - job_started:.1f}s"
            )
            return

        # 3. Graceful fallback when no alignment track and no OMR service configured
        job.engine = "stub-v1"
        job.progress = 100
        job.status = "ready"
        score.omr_status = "manual_only"
        score.omr_message = "PDF 已入库（绑定 .mid/.musicxml 对齐轨即可精准跟弹；或启动 --profile omr 并配置 PIANO_OMR_SERVICE_URL 启用自动 OMR）"
        db.commit()
    except Exception as exc:  # pragma: no cover
        db.rollback()
        record_omr_log(
            f"Job #{job_id} 失败 (耗时 {time.monotonic() - job_started:.1f}s): {exc}",
            level="error",
        )
        job = db.query(OMRJob).filter(OMRJob.id == job_id).first()
        if job:
            job.status = "failed"
            job.error_message = str(exc)
            score = db.query(Score).filter(Score.id == job.score_id).first()
            if score:
                score.omr_status = "failed"
                score.omr_message = f"识别/解析失败: {exc}"
            db.commit()
    finally:
        db.close()


_omr_queue = SerialJobQueue(run_omr_pipeline)


def enqueue_omr_job(job_id: int) -> bool:
    """Queue a single OMR job onto the serialized background worker."""
    return _omr_queue.enqueue(job_id)


def enqueue_omr_jobs(job_ids: list[int]) -> int:
    """Queue multiple OMR jobs in order onto the serialized background worker."""
    return _omr_queue.enqueue_many(job_ids)
