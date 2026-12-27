"""
Asynchronous alignment pack builder & future OMR job runner.

Phase 2: Compiles bound .mid/.musicxml/.mxl/.json alignment tracks into
         80 ms 12-dim L2-normalized Chroma + Onset + Page Anchor JSON packs
         (`settings.align_dir / f"score_{score.id}.align.json"`).
Phase 3: When no alignment track is bound, invoke a containerized OMR engine
         (Homr / oemer / Audiveris) on the x86_64 fnOS host to generate MusicXML
         and feed it straight into `build_alignment_pack`.
"""
import json
from .align_builder import build_alignment_pack
from .config import settings
from .database import SessionLocal
from .models import OMRJob, Score


def run_omr_pipeline(job_id: int) -> None:
    db = SessionLocal()
    try:
        job = db.query(OMRJob).filter(OMRJob.id == job_id).first()
        if not job:
            return
        score = db.query(Score).filter(Score.id == job.score_id).first()
        if not score:
            return

        job.status = "processing"
        job.progress = 25
        score.omr_status = "processing"
        if score.align_filename:
            score.omr_message = "正在解析对齐轨并生成 12 维 Chroma 特征包..."
        else:
            score.omr_message = "正在检查扫描页面..."
        db.commit()

        if score.align_filename:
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
        else:
            job.engine = "stub-v1"
            job.progress = 100
            job.status = "ready"
            score.omr_status = "manual_only"
            score.omr_message = "PDF 已入库（绑定 .mid/.musicxml 对齐轨即可启用精准跟弹；阶段 3 将接入 OMR 自动识别）"

        db.commit()
    except Exception as exc:  # pragma: no cover
        db.rollback()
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
