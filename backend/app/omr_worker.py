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
from datetime import datetime, timezone
from pathlib import Path

from .align_builder import build_alignment_pack
from .config import settings
from .database import SessionLocal
from .models import OMRJob, Score
from .omr_engine import (
    OMREngineError,
    OMRNotFoundError,
    SerialJobQueue,
    assess_musicxml_quality,
    call_omr_recognize_images,
    call_omr_recognize_pdf,
    call_omr_recognize_pdf_page,
    call_omr_render_pdf_page,
    cancel_omr_service_task,
    has_pdftoppm,
    merge_musicxml_pages,
    musicxml_quality_score,
    parse_job_engine_override,
    record_omr_log,
    render_pdf_single_page_to_png,
    render_pdf_to_pngs,
    resolve_omr_engines,
)
from .omr_preprocess import preprocess_teaching_score_image
from .vlm_repair import (
    detect_empty_measures_in_pack,
    is_vlm_configured,
    patch_alignment_pack_measures,
    request_vlm_measure_repair,
)


def _obtain_page_png_for_vlm(
    pdf_path: Path,
    page_num: int,
    work_dir: Path,
    raw_pngs_map: dict[int, Path],
    engines: list[tuple[str, str]],
) -> Path | None:
    """Obtain an unmasked PNG render for a single PDF page (local pdftoppm or engine /render-page)."""
    existing = raw_pngs_map.get(page_num)
    if existing is not None and existing.exists():
        return existing

    vlm_dir = work_dir / "vlm"
    if has_pdftoppm():
        try:
            rendered = render_pdf_single_page_to_png(pdf_path, vlm_dir, page_num, dpi=180)
            raw_pngs_map[page_num] = rendered
            return rendered
        except Exception as exc:
            record_omr_log(f"本地 pdftoppm 渲染第 {page_num} 页供 VLM 使用失败: {exc}", level="warning")

    for eng_label, eng_url in engines:
        try:
            png_bytes = call_omr_render_pdf_page(
                eng_url,
                pdf_path,
                page_num,
                dpi=180,
                timeout_sec=60,
            )
            vlm_dir.mkdir(parents=True, exist_ok=True)
            out_path = vlm_dir / f"page-{page_num:03d}.png"
            out_path.write_bytes(png_bytes)
            raw_pngs_map[page_num] = out_path
            return out_path
        except Exception as exc:
            record_omr_log(
                f"调用 {eng_label} /render-page 渲染第 {page_num} 页失败: {exc}",
                level="warning",
            )
    return None


class _JobCancelled(Exception):
    """Internal control-flow signal raised when an OMR job is cancelled."""


def _restore_score_status_after_cancel(score: Score) -> None:
    has_pack = bool(score.align_filename) and (
        settings.align_dir / f"score_{score.id}.align.json"
    ).exists()
    if has_pack:
        score.omr_status = "ready"
        score.omr_message = "已手动停止重新识别（保留原有对齐轨）"
    else:
        score.omr_status = "cancelled"
        score.omr_message = "已手动停止识别"


def _is_job_cancelled(db, job_id: int) -> bool:
    if _omr_queue.is_cancelled(job_id):
        return True
    try:
        status_row = db.query(OMRJob.status).filter(OMRJob.id == job_id).first()
        return bool(status_row and status_row[0] == "cancelled")
    except Exception:
        return False


def _ensure_not_cancelled(db, job_id: int) -> None:
    if _is_job_cancelled(db, job_id):
        raise _JobCancelled()


def run_omr_pipeline(job_id: int) -> None:
    db = SessionLocal()
    job_started = time.monotonic()
    try:
        job = db.query(OMRJob).filter(OMRJob.id == job_id).first()
        if not job:
            return
        if job.status == "cancelled" or _omr_queue.is_cancelled(job_id):
            record_omr_log(f"Job #{job_id} 启动前已取消，直接跳过")
            return
        score = db.query(Score).filter(Score.id == job.score_id).first()
        if not score:
            return

        force_omr, primary_mode, strict_engine = parse_job_engine_override(
            job.engine or "",
            settings.omr_primary_engine,
        )
        engines = resolve_omr_engines(
            settings.omr_service_url,
            settings.audiveris_service_url,
            primary_mode,
            strict=strict_engine,
        )

        job.status = "processing"
        job.progress = 20
        score.omr_status = "processing"
        if score.align_filename and not force_omr:
            score.omr_message = "正在解析对齐轨并生成 12 维 Chroma 特征包..."
        elif engines:
            score.omr_message = f"正在执行教学双谱去色预处理并调用 {engines[0][0]} 识别..."
        else:
            score.omr_message = "正在检查扫描页面..."
        db.commit()

        # 1. If an alignment track is already bound and retry did not force OMR, compile it directly (Phase 2 fast path)
        if score.align_filename and (not force_omr or (not engines and not strict_engine)):
            _ensure_not_cancelled(db, job_id)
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
            _ensure_not_cancelled(db, job_id)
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

        if force_omr and strict_engine and not engines:
            raise OMREngineError(f"未配置所选 OMR 引擎（{primary_mode}），请检查 .env 中的服务地址")

        # 2. Run Phase 3 OMR when at least one engine URL is configured
        if engines:
            pdf_path = settings.pdf_dir / score.pdf_filename
            if not pdf_path.exists():
                raise FileNotFoundError(f"PDF 文件缺失: {score.pdf_filename}")

            primary_label, service_url = engines[0]
            secondary_pair = engines[1] if len(engines) > 1 else None
            max_pages = max(1, min(20, score.page_count or 1))
            engine_desc = " -> ".join(lbl for lbl, _ in engines)
            record_omr_log(
                f"Job #{job.id} 启动 OMR: score #{score.id}《{score.title}》, "
                f"pages={score.page_count or 1} (处理前 {max_pages} 页), "
                f"engines=[{engine_desc}], force={force_omr}, strict={strict_engine}, timeout={settings.omr_timeout_sec}s"
            )

            work_dir = settings.omr_work_dir / f"score_{score.id}"
            raw_dir = work_dir / "raw"
            clean_dir = work_dir / "clean"
            clean_paths: list[Path] = []
            raw_pngs_map: dict[int, Path] = {}
            stats_list: list[dict] = []
            engines_used: list[str] = []

            if has_pdftoppm():
                _ensure_not_cancelled(db, job_id)
                raw_pngs = render_pdf_to_pngs(
                    pdf_path,
                    raw_dir,
                    dpi=220,
                    max_pages=max_pages,
                )
                for idx, raw_png in enumerate(raw_pngs, start=1):
                    _ensure_not_cancelled(db, job_id)
                    raw_pngs_map[idx] = raw_png
                    out_png = clean_dir / f"page-{idx:03d}.png"
                    st = preprocess_teaching_score_image(raw_png, out_png)
                    clean_paths.append(out_png)
                    stats_list.append(st.to_dict())

                _ensure_not_cancelled(db, job_id)
                job.progress = 55
                score.omr_message = f"已完成 {len(clean_paths)} 页去色/裁谱预处理，正在调用 {primary_label} 识别音符..."
                db.commit()

                musicxml_bytes: bytes | None = None
                engine_name = f"{primary_label}-v1"
                primary_err: Exception | None = None
                try:
                    musicxml_bytes, engine_name = call_omr_recognize_images(
                        service_url,
                        clean_paths,
                        timeout_sec=settings.omr_timeout_sec,
                    )
                    engines_used.append(engine_name)
                except Exception as exc:
                    primary_err = exc
                    record_omr_log(
                        f"Job #{job.id} 主引擎 {primary_label} 失败: {exc}",
                        level="warning",
                    )

                _ensure_not_cancelled(db, job_id)
                if secondary_pair and (
                    musicxml_bytes is None or assess_musicxml_quality(musicxml_bytes)["degraded"]
                ):
                    sec_label, sec_url = secondary_pair
                    record_omr_log(
                        f"Job #{job.id} 触发备用引擎 {sec_label} 对比/兜底...",
                        level="warning",
                    )
                    try:
                        sec_xml, sec_engine = call_omr_recognize_images(
                            sec_url,
                            clean_paths,
                            timeout_sec=settings.omr_timeout_sec,
                        )
                        if musicxml_bytes is None or musicxml_quality_score(sec_xml) > musicxml_quality_score(musicxml_bytes):
                            musicxml_bytes = sec_xml
                            engine_name = sec_engine
                            engines_used.append(sec_engine)
                    except Exception as exc:
                        record_omr_log(f"Job #{job.id} 备用引擎 {sec_label} 也失败: {exc}", level="warning")

                if musicxml_bytes is None:
                    raise primary_err or OMREngineError("所有 OMR 引擎均未返回有效 MusicXML")
                _ensure_not_cancelled(db, job_id)
            else:
                page_xmls: list[bytes] = []
                empty_details: list[str] = []
                engine_name = f"{primary_label}-v1"
                fell_back_to_whole_pdf = False
                for page_num in range(1, max_pages + 1):
                    _ensure_not_cancelled(db, job_id)
                    job.progress = 20 + int((page_num - 1) * 70 / max_pages)
                    score.omr_message = f"正在识别第 {page_num}/{max_pages} 页（{primary_label}）..."
                    db.commit()
                    t_page = time.monotonic()
                    xml_bytes: bytes | None = None
                    used_eng = f"{primary_label}-v1"
                    primary_page_err: Exception | None = None
                    try:
                        xml_bytes, used_eng = call_omr_recognize_pdf_page(
                            service_url,
                            pdf_path,
                            page_num,
                            timeout_sec=settings.omr_timeout_sec,
                            empty_details=empty_details,
                        )
                    except OMRNotFoundError:
                        _ensure_not_cancelled(db, job_id)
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
                            engines_used.append(engine_name)
                            fell_back_to_whole_pdf = True
                            break
                        raise
                    except Exception as exc:
                        primary_page_err = exc
                        record_omr_log(
                            f"Job #{job.id} 第 {page_num} 页主引擎 {primary_label} 异常: {exc}",
                            level="warning",
                        )

                    _ensure_not_cancelled(db, job_id)
                    # Dual-engine per-page fallback/quality comparison
                    need_secondary = secondary_pair is not None and (
                        xml_bytes is None or assess_musicxml_quality(xml_bytes)["degraded"]
                    )
                    if need_secondary and secondary_pair is not None:
                        sec_label, sec_url = secondary_pair
                        score.omr_message = f"第 {page_num}/{max_pages} 页退化/失败，正在用 {sec_label} 对比补全..."
                        db.commit()
                        try:
                            sec_xml, sec_eng = call_omr_recognize_pdf_page(
                                sec_url,
                                pdf_path,
                                page_num,
                                timeout_sec=settings.omr_timeout_sec,
                                empty_details=empty_details,
                            )
                            if sec_xml is not None:
                                if xml_bytes is None or musicxml_quality_score(sec_xml) > musicxml_quality_score(xml_bytes):
                                    record_omr_log(
                                        f"Job #{job.id} 第 {page_num} 页采用 {sec_eng} 结果（优于 {primary_label}）"
                                    )
                                    xml_bytes = sec_xml
                                    used_eng = sec_eng
                        except Exception as sec_exc:
                            record_omr_log(
                                f"Job #{job.id} 第 {page_num} 页备用引擎 {sec_label} 异常: {sec_exc}",
                                level="warning",
                            )
                    elif primary_page_err is not None:
                        raise primary_page_err

                    _ensure_not_cancelled(db, job_id)
                    dt_page = time.monotonic() - t_page
                    if xml_bytes is not None:
                        page_xmls.append(xml_bytes)
                        if used_eng not in engines_used:
                            engines_used.append(used_eng)
                        record_omr_log(
                            f"Job #{job.id} 第 {page_num}/{max_pages} 页完成 ({used_eng}, {len(xml_bytes)} B, {dt_page:.1f}s)"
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
                    engine_name = "+".join(engines_used) if engines_used else f"{primary_label}-v1"
                    record_omr_log(
                        f"Job #{job.id} 已合并 {len(page_xmls)} 页 MusicXML ({engine_name}, {len(musicxml_bytes)} B)"
                    )

            _ensure_not_cancelled(db, job_id)
            settings.align_dir.mkdir(parents=True, exist_ok=True)
            align_filename = f"{uuid.uuid4().hex}.musicxml"
            align_path = settings.align_dir / align_filename
            align_path.write_bytes(musicxml_bytes)

            pack = build_alignment_pack(
                source_path=align_path,
                score_id=score.id,
                page_count=max(1, score.page_count or 1),
            )

            # Optional VLM JSON patcher for remaining empty/degraded measures
            vlm_patched = 0
            if is_vlm_configured(
                settings.vlm_enabled,
                settings.vlm_api_url,
                settings.vlm_api_key,
            ):
                empty_measures = detect_empty_measures_in_pack(pack, min_empty=1)
                if empty_measures:
                    record_omr_log(
                        f"Job #{job.id} 检测到空小节 {empty_measures[:12]}，尝试调用外部 VLM API ({settings.vlm_model}) 轻量 JSON 补刀..."
                    )
                    try:
                        # Group empty measures by page anchor
                        anchors = pack.get("page_anchors") or []
                        for anchor in anchors:
                            p_num = int(anchor.get("page", 1))
                            m_start = int(anchor.get("start_measure", 1))
                            m_end = int(anchor.get("end_measure", m_start))
                            page_targets = [m for m in empty_measures if m_start <= m <= m_end]
                            if not page_targets:
                                continue
                            img_path = _obtain_page_png_for_vlm(
                                pdf_path,
                                p_num,
                                work_dir,
                                raw_pngs_map,
                                engines,
                            )
                            if img_path is None or not img_path.exists():
                                continue
                            events = request_vlm_measure_repair(
                                image_path=img_path,
                                target_measures=page_targets,
                                api_url=settings.vlm_api_url or "",
                                api_key=settings.vlm_api_key or "",
                                model=settings.vlm_model,
                                timeout_sec=settings.vlm_timeout_sec,
                                http_proxy=settings.http_proxy,
                                https_proxy=settings.https_proxy,
                            )
                            patched_now = patch_alignment_pack_measures(pack, events)
                            vlm_patched += patched_now
                        if vlm_patched > 0:
                            engine_name = f"{engine_name}+vlm"
                            record_omr_log(f"Job #{job.id} VLM JSON 补刀完成: 修复 {vlm_patched} 个空小节")
                    except Exception as vlm_exc:
                        record_omr_log(f"Job #{job.id} VLM 补刀跳过（不影响主识别结果）: {vlm_exc}", level="warning")

            _ensure_not_cancelled(db, job_id)
            pack_path = settings.align_dir / f"score_{score.id}.align.json"
            pack_path.write_text(json.dumps(pack, ensure_ascii=False), encoding="utf-8")

            old_align_filename = score.align_filename
            score.align_filename = align_filename
            job.engine = engine_name
            job.progress = 100
            job.status = "ready"
            score.omr_status = "ready"
            vlm_note = f"，VLM 补全 {vlm_patched} 小节" if vlm_patched > 0 else ""
            score.omr_message = f"OMR 自动识别完成（{engine_name}，共 {pack['total_measures']} 小节{vlm_note}）"
            db.commit()
            if old_align_filename and old_align_filename != align_filename:
                (settings.align_dir / old_align_filename).unlink(missing_ok=True)
            record_omr_log(
                f"Job #{job.id} 成功: {engine_name}, {pack['total_measures']} 小节{vlm_note}, "
                f"总耗时 {time.monotonic() - job_started:.1f}s"
            )
            return

        # 3. Graceful fallback when no alignment track and no OMR service configured
        _ensure_not_cancelled(db, job_id)
        job.engine = "stub-v1"
        job.progress = 100
        job.status = "ready"
        score.omr_status = "manual_only"
        score.omr_message = "PDF 已入库（绑定 .mid/.musicxml 对齐轨即可精准跟弹；或启动 --profile omr / --profile audiveris 并配置对应服务 URL 启用自动 OMR）"
        db.commit()
    except _JobCancelled:
        db.rollback()
        job = db.query(OMRJob).filter(OMRJob.id == job_id).first()
        if job:
            job.status = "cancelled"
            job.error_message = "已手动停止识别"
            score = db.query(Score).filter(Score.id == job.score_id).first()
            if score:
                _restore_score_status_after_cancel(score)
            db.commit()
        record_omr_log(f"Job #{job_id} 已手动停止 (耗时 {time.monotonic() - job_started:.1f}s)", level="warning")
    except Exception as exc:  # pragma: no cover
        db.rollback()
        if _is_job_cancelled(db, job_id):
            job = db.query(OMRJob).filter(OMRJob.id == job_id).first()
            if job:
                job.status = "cancelled"
                job.error_message = "已手动停止识别"
                score = db.query(Score).filter(Score.id == job.score_id).first()
                if score:
                    _restore_score_status_after_cancel(score)
                db.commit()
            record_omr_log(
                f"Job #{job_id} 已手动停止 (中断原任务: {time.monotonic() - job_started:.1f}s)",
                level="warning",
            )
            return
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


def recover_unfinished_omr_jobs() -> int:
    """Re-enqueue unfinished pending/processing OMR jobs after a backend restart."""
    db = SessionLocal()
    try:
        unfinished = (
            db.query(OMRJob)
            .filter(OMRJob.status.in_(["pending", "processing"]))
            .order_by(OMRJob.id.asc())
            .all()
        )
        if not unfinished:
            return 0

        # Keep only the latest unfinished job per score_id; cancel older duplicates
        latest_by_score: dict[int, OMRJob] = {}
        duplicates: list[OMRJob] = []
        for job in unfinished:
            prev = latest_by_score.get(job.score_id)
            if prev is not None:
                duplicates.append(prev)
            latest_by_score[job.score_id] = job

        for dup in duplicates:
            dup.status = "cancelled"
            dup.error_message = "服务重启时已合并至最新识别任务"

        kept_jobs = sorted(latest_by_score.values(), key=lambda j: j.id)
        kept_ids: list[int] = []
        for job in kept_jobs:
            job.status = "pending"
            job.progress = 0
            job.error_message = ""
            kept_ids.append(job.id)
            score = db.query(Score).filter(Score.id == job.score_id).first()
            if score:
                score.omr_status = "pending"
                score.omr_message = "服务重启后已自动恢复排队识别"

        db.commit()
        added = enqueue_omr_jobs(kept_ids)
        record_omr_log(
            f"启动自动恢复: 共重新入队 {added} 个未完成 OMR 任务（去重取消 {len(duplicates)} 个旧任务）"
        )
        return added
    finally:
        db.close()


def cancel_score_omr_jobs(db, score_id: int) -> dict:
    """Cancel all pending/processing OMR jobs for a single score and stop active Homr if needed."""
    jobs = (
        db.query(OMRJob)
        .filter(OMRJob.score_id == score_id, OMRJob.status.in_(["pending", "processing"]))
        .all()
    )
    job_ids = [j.id for j in jobs]
    had_processing = any(j.status == "processing" for j in jobs)
    for job in jobs:
        job.status = "cancelled"
        job.error_message = "已手动停止识别"

    score = db.query(Score).filter(Score.id == score_id).first()
    score_updated = False
    if score and score.omr_status in ("pending", "processing"):
        _restore_score_status_after_cancel(score)
        score_updated = True

    db.commit()

    q_res = _omr_queue.cancel_jobs(job_ids)
    stopped_active = False
    if had_processing or q_res.get("hit_active"):
        for _lbl, eng_url in resolve_omr_engines(
            settings.omr_service_url,
            settings.audiveris_service_url,
            settings.omr_primary_engine,
        ):
            c_res = cancel_omr_service_task(eng_url)
            if c_res.get("killed_active_process"):
                stopped_active = True

    cancelled_score_ids = [score_id] if (jobs or score_updated) else []
    count = len(jobs)
    msg = (
        f"已停止乐谱 #{score_id} 的识别任务（共 {count} 个）"
        if count > 0 or score_updated
        else f"乐谱 #{score_id} 当前没有进行中或排队中的识别任务"
    )
    if stopped_active:
        msg += "，已立即终止后台 OMR 进程"
    record_omr_log(msg, level="warning")
    return {
        "ok": True,
        "cancelled_jobs": count,
        "cancelled_score_ids": cancelled_score_ids,
        "stopped_active_process": stopped_active,
        "message": msg,
    }


def cancel_all_omr_jobs(db, owner_id: int | None = None) -> dict:
    """Cancel pending/processing OMR jobs (all for admin, or owned scores for regular user)."""
    if owner_id is None:
        jobs = db.query(OMRJob).filter(OMRJob.status.in_(["pending", "processing"])).all()
        scores = db.query(Score).filter(Score.omr_status.in_(["pending", "processing"])).all()
    else:
        owned_scores = db.query(Score.id).filter(Score.uploaded_by == owner_id).all()
        owned_ids = [row[0] for row in owned_scores]
        if owned_ids:
            jobs = (
                db.query(OMRJob)
                .filter(OMRJob.score_id.in_(owned_ids), OMRJob.status.in_(["pending", "processing"]))
                .all()
            )
            scores = (
                db.query(Score)
                .filter(Score.id.in_(owned_ids), Score.omr_status.in_(["pending", "processing"]))
                .all()
            )
        else:
            jobs = []
            scores = []

    job_ids = [j.id for j in jobs]
    had_processing = any(j.status == "processing" for j in jobs)
    score_ids: set[int] = {j.score_id for j in jobs}
    for job in jobs:
        job.status = "cancelled"
        job.error_message = "已手动停止识别"
    for score in scores:
        _restore_score_status_after_cancel(score)
        score_ids.add(score.id)

    db.commit()

    if owner_id is None:
        q_res = _omr_queue.cancel_all()
    else:
        q_res = _omr_queue.cancel_jobs(job_ids)

    stopped_active = False
    configured_engines = resolve_omr_engines(
        settings.omr_service_url,
        settings.audiveris_service_url,
        settings.omr_primary_engine,
    )
    should_kill_remote = (
        (owner_id is None or had_processing or bool(q_res.get("hit_active")))
        and bool(configured_engines)
    )
    if should_kill_remote:
        for _lbl, eng_url in configured_engines:
            c_res = cancel_omr_service_task(eng_url)
            if c_res.get("killed_active_process"):
                stopped_active = True

    msg = f"已停止全部 {len(jobs)} 个识别任务（涉及 {len(score_ids)} 首乐谱）"
    if stopped_active:
        msg += "，已立即终止后台 OMR 进程"
    record_omr_log(msg, level="warning")
    return {
        "ok": True,
        "cancelled_jobs": len(jobs),
        "cancelled_score_ids": sorted(score_ids),
        "stopped_active_process": stopped_active,
        "message": msg,
    }


def run_vlm_repair_for_score(db, score: Score) -> dict:
    """
    Run on-demand VLM JSON patching ONLY for empty measures inside a score's alignment pack.
    Does not overwrite non-empty measures or re-run OMR.
    """
    if not is_vlm_configured(
        settings.vlm_enabled,
        settings.vlm_api_url,
        settings.vlm_api_key,
    ):
        raise ValueError(
            "未启用或未配置外部 VLM API，请在 .env 中设置 PIANO_VLM_ENABLED=true、PIANO_VLM_API_URL 和 PIANO_VLM_API_KEY"
        )

    pack_path = settings.align_dir / f"score_{score.id}.align.json"
    if pack_path.exists():
        pack = json.loads(pack_path.read_text(encoding="utf-8"))
    elif score.align_filename:
        source_path = settings.align_dir / score.align_filename
        if not source_path.exists():
            raise ValueError(f"对齐轨文件缺失: {score.align_filename}")
        pack = build_alignment_pack(
            source_path=source_path,
            score_id=score.id,
            page_count=max(1, score.page_count or 1),
        )
    else:
        raise ValueError("该乐谱暂无对齐特征包，请先执行 OMR 识别或绑定对齐轨")

    empty_measures = detect_empty_measures_in_pack(pack, min_empty=1)
    if not empty_measures:
        return {
            "ok": True,
            "empty_measures": [],
            "patched_measures": 0,
            "remaining_empty_measures": [],
            "message": "未检测到空小节，无需 VLM 补刀",
        }

    pdf_path = settings.pdf_dir / score.pdf_filename
    if not pdf_path.exists():
        raise ValueError(f"PDF 文件缺失: {score.pdf_filename}")

    engines = resolve_omr_engines(
        settings.omr_service_url,
        settings.audiveris_service_url,
        settings.omr_primary_engine,
    )
    work_dir = settings.omr_work_dir / f"score_{score.id}"
    raw_pngs_map: dict[int, Path] = {}
    anchors = pack.get("page_anchors") or []
    patched_total = 0
    rendered_pages = 0

    record_omr_log(
        f"手动 VLM 补刀启动: score #{score.id}《{score.title}》, 空小节={empty_measures[:20]}, model={settings.vlm_model}"
    )

    for anchor in anchors:
        p_num = int(anchor.get("page", 1))
        m_start = int(anchor.get("start_measure", 1))
        m_end = int(anchor.get("end_measure", m_start))
        page_targets = [m for m in empty_measures if m_start <= m <= m_end]
        if not page_targets:
            continue
        img_path = _obtain_page_png_for_vlm(pdf_path, p_num, work_dir, raw_pngs_map, engines)
        if img_path is None or not img_path.exists():
            continue
        rendered_pages += 1
        events = request_vlm_measure_repair(
            image_path=img_path,
            target_measures=page_targets,
            api_url=settings.vlm_api_url or "",
            api_key=settings.vlm_api_key or "",
            model=settings.vlm_model,
            timeout_sec=settings.vlm_timeout_sec,
            http_proxy=settings.http_proxy,
            https_proxy=settings.https_proxy,
        )
        patched_total += patch_alignment_pack_measures(pack, events)

    if rendered_pages == 0:
        raise OMREngineError("无法渲染 PDF 页面供 VLM 分析：请确保 OMR 或 Audiveris 容器在线且已更新至最新版本")

    pack_path.parent.mkdir(parents=True, exist_ok=True)
    pack_path.write_text(json.dumps(pack, ensure_ascii=False), encoding="utf-8")
    remaining = detect_empty_measures_in_pack(pack, min_empty=1)

    if patched_total > 0:
        score.updated_at = datetime.now(timezone.utc)
        base_msg = score.omr_message or "OMR 对齐特征包已就绪"
        if "VLM 补刀" in base_msg:
            score.omr_message = f"对齐特征包已就绪（共 {pack['total_measures']} 小节，已通过 VLM 补刀修复 {patched_total} 小节）"
        else:
            score.omr_message = f"{base_msg}（已 VLM 补刀 {patched_total} 小节）"[:490]
        db.commit()
        db.refresh(score)

    msg = (
        f"VLM 补刀完成：检测到 {len(empty_measures)} 个空小节，成功修补 {patched_total} 个"
        + (f"，剩余 {len(remaining)} 个空小节" if remaining else "")
    )
    record_omr_log(f"手动 VLM 补刀结束: score #{score.id} {msg}")
    return {
        "ok": True,
        "empty_measures": empty_measures,
        "patched_measures": patched_total,
        "remaining_empty_measures": remaining,
        "message": msg,
    }

