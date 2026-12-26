"""
Asynchronous OMR job runner placeholder for Phase 1.

In Phase 3, swap `run_omr_pipeline` to invoke a containerized OMR engine
(Homr / oemer / Audiveris) on the x86_64 fnOS host, generating:
  1. MusicXML file
  2. Measure/page anchor JSON + 12-dim Chroma template pack for ScoreFollower
"""
import time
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
        score.omr_message = "正在预处理扫描页面（阶段 1 占位流水线）..."
        db.commit()

        # Simulate light processing delay so the UI can show async state transitions
        time.sleep(0.8)

        job.progress = 100
        job.status = "ready"
        score.omr_status = "manual_only" if not score.align_filename else "ready"
        score.omr_message = (
            "已绑定对齐轨，可进行跟弹定位"
            if score.align_filename
            else "PDF 已入库（阶段 3 将接入 Homr/Audiveris 自动识别音符与小节锚点）"
        )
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
                score.omr_message = f"识别失败: {exc}"
            db.commit()
    finally:
        db.close()
