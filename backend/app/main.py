import json
import re
import shutil
import tempfile
import urllib.parse
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path

from fastapi import (
    BackgroundTasks,
    Depends,
    FastAPI,
    File,
    Form,
    HTTPException,
    Query,
    UploadFile,
    status,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from pypdf import PdfReader
from sqlalchemy import or_
from sqlalchemy.orm import Session

from .align_builder import (
    build_alignment_pack,
    reanchor_alignment_pack,
    upgrade_legacy_align_pack_if_needed,
)
from .omr_scan import select_unscanned_scores
from .auth import (
    create_access_token,
    get_current_user,
    get_current_user_optional,
    hash_password,
    require_admin,
    verify_password,
)
from .backup_manager import (
    BackupError,
    backup_task_manager,
    build_personal_account_backup,
    create_full_backup_zip,
    get_backup_overview,
    resolve_sqlite_path,
    restore_from_backup_zip,
    restore_personal_account_backup,
    validate_backup_filename,
)
from .batch_importer import (
    ALIGN_EXTENSIONS,
    BatchRawFile,
    PairedBatchEntry,
    extract_zip_to_dir,
    has_pdf_magic,
    is_ignored_entry,
    list_server_batch_directory,
    normalize_rel_path,
    normalize_title_for_dedup,
    pair_files_by_directory_and_stem,
    parse_filename_metadata,
    resolve_item_metadata,
    scan_server_batch_dir,
)
from .book_splitter import (
    analyze_pdf_book,
    extract_single_page_pdf_bytes,
    inspect_single_pdf_first_page,
    slice_pdf_to_file,
)
from .config import settings
from .database import Base, SessionLocal, engine, get_db
from .importers import (
    DownloadError,
    UnsafeURLError,
    detect_and_validate_align_bytes,
    extract_or_merge_pdf,
    fetch_bytes,
    fetch_mutopia_piece,
    find_duplicate,
    is_mutopia_url,
    make_mutopia_key,
    make_url_key,
    record_source,
    remove_by_score_id,
    search_mutopia,
    validate_external_url,
)
from .models import (
    OMRJob,
    PracticeSession,
    Score,
    User,
    UserLibrary,
    UserScoreSetting,
    UserStreakSetting,
)
from .omr_engine import (
    OMREngineError,
    check_omr_service_health,
    fetch_omr_service_logs,
    get_backend_omr_logs,
    has_pdftoppm,
    resolve_omr_engines,
    trigger_omr_models_sync,
)
from .vlm_repair import is_vlm_configured
from .omr_worker import (
    cancel_all_omr_jobs,
    cancel_score_omr_jobs,
    enqueue_omr_job,
    enqueue_omr_jobs,
    recover_unfinished_omr_jobs,
    run_vlm_repair_for_score,
)
from .practice_stats import (
    compute_practice_summary,
    compute_users_practice_overview,
    normalize_frozen_dates,
    normalize_rest_weekdays,
)
from .schemas import (
    AlignAnchorsUpdate,
    AlignmentPackOut,
    BackupCreateRequest,
    BackupFileItemOut,
    BackupOverviewOut,
    BackupRestoreResponse,
    BackupTaskOut,
    BatchAnalyzeDirectoryRequest,
    BatchAnalyzeResponse,
    BatchCandidateItemOut,
    BatchCommitFailedItemOut,
    BatchCommitRequest,
    BatchCommitResponse,
    BatchDirectoryInfoOut,
    BatchLibraryActionRequest,
    BatchOmrRetryRequest,
    ScanUnscannedOmrRequest,
    BatchScoreActionResponse,
    BatchScoreIdsRequest,
    BatchScoreSkippedOut,
    BatchSubdirOut,
    BookAnalyzeInboxRequest,
    BookAnalyzeResponse,
    BookCommitRequest,
    BookCommitResponse,
    BookInboxFileOut,
    BookPieceCandidateOut,
    ChangePasswordRequest,
    ExternalImportRequest,
    ExternalImportResponse,
    ExternalSearchItem,
    ExternalSearchResponse,
    LibraryPreferenceUpdate,
    LoginRequest,
    MetronomeSettingOut,
    MetronomeSettingUpdate,
    OMRJobOut,
    OmrEngineChoice,
    PersonalRestoreResponse,
    PracticeSessionCreate,
    PracticeSessionOut,
    PracticeSummaryOut,
    RegisterRequest,
    ScoreCountsOut,
    ScoreLayoutOut,
    ScoreLayoutUpdate,
    ScoreOut,
    ScoreUpdate,
    StreakSettingsUpdate,
    TokenResponse,
    UserAdminUpdate,
    UserOut,
)


def _bootstrap_admin() -> None:
    db = SessionLocal()
    try:
        if db.query(User).count() == 0:
            admin = User(
                username=settings.bootstrap_admin_username,
                display_name="管理员",
                password_hash=hash_password(settings.bootstrap_admin_password),
                role="admin",
                is_active=True,
            )
            db.add(admin)
            db.commit()
    finally:
        db.close()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    settings.pdf_dir.mkdir(parents=True, exist_ok=True)
    settings.align_dir.mkdir(parents=True, exist_ok=True)
    settings.inbox_dir.mkdir(parents=True, exist_ok=True)
    settings.book_sessions_dir.mkdir(parents=True, exist_ok=True)
    settings.batch_import_dir.mkdir(parents=True, exist_ok=True)
    settings.batch_sessions_dir.mkdir(parents=True, exist_ok=True)
    settings.backups_dir.mkdir(parents=True, exist_ok=True)
    Base.metadata.create_all(bind=engine)
    _bootstrap_admin()
    try:
        recover_unfinished_omr_jobs()
    except Exception:
        pass
    yield


app = FastAPI(
    title=settings.app_name,
    version="0.1.0",
    description="iPad 钢琴练习工作台后端 API（OpenAPI 契约可复用至未来 SwiftUI / Capacitor 原生客户端）",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def _split_tags(raw: str) -> list[str]:
    return [t.strip() for t in (raw or "").split(",") if t.strip()]


def _join_tags(tags: list[str] | str | None) -> str:
    if tags is None:
        return ""
    if isinstance(tags, str):
        return ",".join(_split_tags(tags))
    return ",".join(t.strip() for t in tags if t.strip())


def _align_pack_path(score_id: int) -> Path:
    return settings.align_dir / f"score_{score_id}.align.json"


def _layout_path(score_id: int) -> Path:
    return settings.align_dir / f"score_{score_id}.layout.json"


def _serialize_score(score: Score, lib_entry: UserLibrary | None) -> ScoreOut:
    return ScoreOut(
        id=score.id,
        title=score.title,
        composer=score.composer,
        tags=_split_tags(score.tags),
        key_signature=score.key_signature,
        difficulty=score.difficulty,
        page_count=score.page_count,
        has_alignment_track=bool(score.align_filename),
        omr_status=score.omr_status,
        omr_message=score.omr_message,
        visibility=score.visibility,
        uploaded_by=score.uploaded_by,
        created_at=score.created_at,
        updated_at=score.updated_at,
        in_my_library=lib_entry is not None,
        preferred_turn_mode=(lib_entry.preferred_turn_mode if lib_entry else "half"),
        last_page=(lib_entry.last_page if lib_entry else 1),
        pdf_url=f"/api/scores/{score.id}/pdf",
        align_pack_url=(f"/api/scores/{score.id}/align-pack" if score.align_filename else None),
    )


def _can_view_score(score: Score, user: User | None) -> bool:
    if score.visibility == "public":
        return True
    if not user:
        return False
    return user.role == "admin" or score.uploaded_by == user.id


def _can_edit_score(score: Score, user: User) -> bool:
    return user.role == "admin" or score.uploaded_by == user.id


# ---------- Health ----------

@app.get("/api/health", tags=["system"])
def health_check():
    return {"status": "ok", "service": settings.app_name, "version": "0.1.0"}


# ---------- Auth ----------

@app.post("/api/auth/register", response_model=TokenResponse, tags=["auth"])
def register(payload: RegisterRequest, db: Session = Depends(get_db)):
    username = payload.username.strip()
    existing = db.query(User).filter(User.username == username).first()
    if existing:
        raise HTTPException(status_code=400, detail="用户名已存在")

    user = User(
        username=username,
        display_name=(payload.display_name.strip() or username),
        password_hash=hash_password(payload.password),
        role="user",
        is_active=True,
    )
    db.add(user)
    db.commit()
    db.refresh(user)

    token = create_access_token(user.id, user.username, user.role)
    return TokenResponse(access_token=token, user=UserOut.model_validate(user))


@app.post("/api/auth/login", response_model=TokenResponse, tags=["auth"])
def login(payload: LoginRequest, db: Session = Depends(get_db)):
    user = db.query(User).filter(User.username == payload.username.strip()).first()
    if not user or not verify_password(payload.password, user.password_hash):
        raise HTTPException(status_code=401, detail="用户名或密码错误")
    if not user.is_active:
        raise HTTPException(status_code=403, detail="该账号已被管理员禁用")

    token = create_access_token(user.id, user.username, user.role)
    return TokenResponse(access_token=token, user=UserOut.model_validate(user))


@app.get("/api/auth/me", response_model=UserOut, tags=["auth"])
def get_me(current_user: User = Depends(get_current_user)):
    return UserOut.model_validate(current_user)


@app.post("/api/auth/change-password", tags=["auth"])
def change_password(
    payload: ChangePasswordRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    if not verify_password(payload.current_password, current_user.password_hash):
        raise HTTPException(status_code=400, detail="当前密码不正确")
    if payload.current_password == payload.new_password:
        raise HTTPException(status_code=400, detail="新密码不能与当前密码相同")
    current_user.password_hash = hash_password(payload.new_password)
    db.commit()
    return {"ok": True, "message": "密码修改成功"}


# ---------- Scores & Search ----------

@app.get("/api/scores", response_model=list[ScoreOut], tags=["scores"])
def list_scores(
    scope: str = Query(default="all", pattern="^(all|mine|public)$"),
    q: str = Query(default=""),
    tag: str = Query(default=""),
    db: Session = Depends(get_db),
    current_user: User | None = Depends(get_current_user_optional),
):
    query = db.query(Score)

    if scope == "mine":
        if not current_user:
            raise HTTPException(status_code=401, detail="请先登录后查看我的曲库")
        query = query.join(UserLibrary, UserLibrary.score_id == Score.id).filter(
            UserLibrary.user_id == current_user.id
        )
    elif scope == "public":
        query = query.filter(Score.visibility == "public")
    else:
        if current_user and current_user.role == "admin":
            pass
        elif current_user:
            query = query.filter(
                or_(Score.visibility == "public", Score.uploaded_by == current_user.id)
            )
        else:
            query = query.filter(Score.visibility == "public")

    keyword = q.strip()
    if keyword:
        like = f"%{keyword}%"
        query = query.filter(
            or_(
                Score.title.ilike(like),
                Score.composer.ilike(like),
                Score.tags.ilike(like),
            )
        )

    tag_filter = tag.strip()
    if tag_filter:
        query = query.filter(Score.tags.ilike(f"%{tag_filter}%"))

    scores = query.order_by(Score.updated_at.desc()).all()

    lib_map: dict[int, UserLibrary] = {}
    if current_user and scores:
        score_ids = [s.id for s in scores]
        entries = (
            db.query(UserLibrary)
            .filter(UserLibrary.user_id == current_user.id, UserLibrary.score_id.in_(score_ids))
            .all()
        )
        lib_map = {e.score_id: e for e in entries}

    return [_serialize_score(s, lib_map.get(s.id)) for s in scores]


@app.post("/api/scores", response_model=ScoreOut, status_code=status.HTTP_201_CREATED, tags=["scores"])
async def upload_score(
    background_tasks: BackgroundTasks,
    title: str = Form(..., min_length=1, max_length=200),
    composer: str = Form(default=""),
    tags: str = Form(default=""),
    key_signature: str = Form(default=""),
    difficulty: str = Form(default=""),
    visibility: str = Form(default="public"),
    add_to_library: bool = Form(default=True),
    pdf_file: UploadFile = File(...),
    align_file: UploadFile | None = File(default=None),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin),
):
    if visibility not in ("public", "private"):
        raise HTTPException(status_code=400, detail="visibility 只能为 public 或 private")

    if not pdf_file.filename or not pdf_file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="请上传 PDF 格式的扫描乐谱")

    pdf_name = f"{uuid.uuid4().hex}.pdf"
    pdf_path = settings.pdf_dir / pdf_name
    content = await pdf_file.read()
    if len(content) == 0:
        raise HTTPException(status_code=400, detail="上传的 PDF 文件为空")
    pdf_path.write_bytes(content)

    page_count = 0
    try:
        reader = PdfReader(str(pdf_path))
        page_count = len(reader.pages)
    except Exception:
        page_count = 1

    align_name: str | None = None
    if align_file and align_file.filename:
        ext = Path(align_file.filename).suffix.lower()
        if ext not in (".mid", ".midi", ".musicxml", ".xml", ".mxl", ".json"):
            pdf_path.unlink(missing_ok=True)
            raise HTTPException(
                status_code=400,
                detail="对齐轨仅支持 .mid / .musicxml / .xml / .mxl / .json",
            )
        align_name = f"{uuid.uuid4().hex}{ext}"
        align_path = settings.align_dir / align_name
        align_path.write_bytes(await align_file.read())

    score = Score(
        title=title.strip(),
        composer=composer.strip(),
        tags=_join_tags(tags),
        key_signature=key_signature.strip(),
        difficulty=difficulty.strip(),
        page_count=page_count,
        pdf_filename=pdf_name,
        align_filename=align_name,
        omr_status="pending",
        omr_message="已加入识别队列",
        visibility=visibility,
        uploaded_by=current_user.id,
    )
    db.add(score)
    db.commit()
    db.refresh(score)

    lib_entry: UserLibrary | None = None
    if add_to_library:
        lib_entry = UserLibrary(user_id=current_user.id, score_id=score.id)
        db.add(lib_entry)
        db.commit()
        db.refresh(lib_entry)

    job = OMRJob(score_id=score.id, status="pending", progress=0, engine="stub-v1")
    db.add(job)
    db.commit()
    db.refresh(job)

    background_tasks.add_task(enqueue_omr_job, job.id)

    return _serialize_score(score, lib_entry)


@app.get("/api/scores/counts", response_model=ScoreCountsOut, tags=["scores"])
def get_score_counts(
    q: str = Query(default=""),
    tag: str = Query(default=""),
    db: Session = Depends(get_db),
    current_user: User | None = Depends(get_current_user_optional),
):
    keyword = q.strip()
    tag_filter = tag.strip()

    def apply_filters(qry):
        if keyword:
            like = f"%{keyword}%"
            qry = qry.filter(
                or_(
                    Score.title.ilike(like),
                    Score.composer.ilike(like),
                    Score.tags.ilike(like),
                )
            )
        if tag_filter:
            qry = qry.filter(Score.tags.ilike(f"%{tag_filter}%"))
        return qry

    public_count = apply_filters(
        db.query(Score).filter(Score.visibility == "public")
    ).count()
    mine_count = 0
    if current_user:
        mine_count = apply_filters(
            db.query(Score)
            .join(UserLibrary, UserLibrary.score_id == Score.id)
            .filter(UserLibrary.user_id == current_user.id)
        ).count()
    return ScoreCountsOut(mine=mine_count, public=public_count)


@app.get("/api/scores/{score_id}", response_model=ScoreOut, tags=["scores"])
def get_score(
    score_id: int,
    db: Session = Depends(get_db),
    current_user: User | None = Depends(get_current_user_optional),
):
    score = db.query(Score).filter(Score.id == score_id).first()
    if not score:
        raise HTTPException(status_code=404, detail="乐谱不存在")
    if not _can_view_score(score, current_user):
        raise HTTPException(status_code=403, detail="无权访问该乐谱")

    lib_entry = None
    if current_user:
        lib_entry = (
            db.query(UserLibrary)
            .filter(UserLibrary.user_id == current_user.id, UserLibrary.score_id == score_id)
            .first()
        )
    return _serialize_score(score, lib_entry)


@app.patch("/api/scores/{score_id}", response_model=ScoreOut, tags=["scores"])
def update_score(
    score_id: int,
    payload: ScoreUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    score = db.query(Score).filter(Score.id == score_id).first()
    if not score:
        raise HTTPException(status_code=404, detail="乐谱不存在")
    if not _can_edit_score(score, current_user):
        raise HTTPException(status_code=403, detail="无权编辑该乐谱")

    if payload.title is not None:
        score.title = payload.title.strip()
    if payload.composer is not None:
        score.composer = payload.composer.strip()
    if payload.tags is not None:
        score.tags = _join_tags(payload.tags)
    if payload.key_signature is not None:
        score.key_signature = payload.key_signature.strip()
    if payload.difficulty is not None:
        score.difficulty = payload.difficulty.strip()
    if payload.visibility is not None:
        score.visibility = payload.visibility

    db.commit()
    db.refresh(score)

    lib_entry = (
        db.query(UserLibrary)
        .filter(UserLibrary.user_id == current_user.id, UserLibrary.score_id == score_id)
        .first()
    )
    return _serialize_score(score, lib_entry)


def _delete_score_assets_and_row(score: Score, db: Session) -> None:
    (settings.pdf_dir / score.pdf_filename).unlink(missing_ok=True)
    if score.align_filename:
        (settings.align_dir / score.align_filename).unlink(missing_ok=True)
    _align_pack_path(score.id).unlink(missing_ok=True)
    _layout_path(score.id).unlink(missing_ok=True)
    omr_dir = settings.omr_work_dir / f"score_{score.id}"
    if omr_dir.exists():
        shutil.rmtree(omr_dir, ignore_errors=True)
    db.delete(score)
    remove_by_score_id(score.id)


@app.delete("/api/scores/{score_id}", tags=["scores"])
def delete_score(
    score_id: int,
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    score = db.query(Score).filter(Score.id == score_id).first()
    if not score:
        raise HTTPException(status_code=404, detail="乐谱不存在")

    _delete_score_assets_and_row(score, db)
    db.commit()
    return {"ok": True}


@app.post("/api/scores/batch/library", response_model=BatchScoreActionResponse, tags=["library"])
def batch_library_action(
    payload: BatchLibraryActionRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    unique_ids = list(dict.fromkeys(payload.score_ids))
    succeeded_ids: list[int] = []
    skipped: list[BatchScoreSkippedOut] = []

    if payload.action == "add":
        for sid in unique_ids:
            score = db.query(Score).filter(Score.id == sid).first()
            if not score:
                skipped.append(BatchScoreSkippedOut(score_id=sid, reason="乐谱不存在"))
                continue
            if not _can_view_score(score, current_user):
                skipped.append(BatchScoreSkippedOut(score_id=sid, reason="无权入库该乐谱"))
                continue
            entry = (
                db.query(UserLibrary)
                .filter(UserLibrary.user_id == current_user.id, UserLibrary.score_id == sid)
                .first()
            )
            if not entry:
                db.add(UserLibrary(user_id=current_user.id, score_id=sid))
            succeeded_ids.append(sid)
        db.commit()
        msg = f"已将 {len(succeeded_ids)} 首乐谱加入我的曲库"
    else:
        for sid in unique_ids:
            entry = (
                db.query(UserLibrary)
                .filter(UserLibrary.user_id == current_user.id, UserLibrary.score_id == sid)
                .first()
            )
            if entry:
                db.delete(entry)
            succeeded_ids.append(sid)
        db.commit()
        msg = f"已将 {len(succeeded_ids)} 首乐谱移出我的曲库"

    if skipped:
        msg += f"，跳过 {len(skipped)} 首"
    return BatchScoreActionResponse(succeeded_ids=succeeded_ids, skipped=skipped, message=msg)


@app.post("/api/scores/batch/omr-retry", response_model=BatchScoreActionResponse, tags=["omr"])
def batch_retry_omr(
    payload: BatchOmrRetryRequest,
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    unique_ids = list(dict.fromkeys(payload.score_ids))
    succeeded_ids: list[int] = []
    skipped: list[BatchScoreSkippedOut] = []
    created_jobs: list[OMRJob] = []

    engine_choice = payload.engine
    engines = resolve_omr_engines(
        settings.omr_service_url,
        settings.audiveris_service_url,
        settings.omr_primary_engine if engine_choice == "auto" else engine_choice,
        strict=(engine_choice != "auto"),
    )
    job_engine = f"retry:{engine_choice}"
    engine_label = {"auto": "自动对比", "homr": "Homr", "audiveris": "Audiveris"}.get(engine_choice, engine_choice)
    for sid in unique_ids:
        score = db.query(Score).filter(Score.id == sid).first()
        if not score:
            skipped.append(BatchScoreSkippedOut(score_id=sid, reason="乐谱不存在"))
            continue

        score.omr_status = "pending"
        score.omr_message = f"已加入批量识别队列（{engine_label}）" if engines else "已加入批量识别队列"
        job = OMRJob(score_id=score.id, status="pending", progress=0, engine=job_engine)
        db.add(job)
        created_jobs.append(job)
        succeeded_ids.append(sid)

    if created_jobs:
        db.commit()
        for job in created_jobs:
            db.refresh(job)
        enqueue_omr_jobs([job.id for job in created_jobs])

    msg = f"已将 {len(succeeded_ids)} 首乐谱加入串行识别队列（{engine_label}）"
    if skipped:
        msg += f"，跳过 {len(skipped)} 首"
    return BatchScoreActionResponse(succeeded_ids=succeeded_ids, skipped=skipped, message=msg)


@app.post("/api/omr/scan-unscanned", response_model=BatchScoreActionResponse, tags=["omr"])
def scan_unscanned_omr(
    payload: ScanUnscannedOmrRequest,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    all_scores = db.query(Score).order_by(Score.id.asc()).all()
    lib_ids = (
        {
            row[0]
            for row in db.query(UserLibrary.score_id)
            .filter(UserLibrary.user_id == admin.id)
            .all()
        }
        if payload.scope == "mine"
        else set()
    )
    active_job_score_ids = {
        row[0]
        for row in db.query(OMRJob.score_id)
        .filter(OMRJob.status.in_(["pending", "processing"]))
        .all()
    }

    candidates, skipped_pairs = select_unscanned_scores(
        all_scores,
        scope=payload.scope,
        library_score_ids=lib_ids,
        include_failed=payload.include_failed,
        active_job_score_ids=active_job_score_ids,
        pdf_exists=lambda fname: (settings.pdf_dir / fname).exists(),
    )

    engine_choice = payload.engine
    engine_label = {"auto": "自动对比", "homr": "Homr", "audiveris": "Audiveris"}.get(
        engine_choice, engine_choice
    )
    job_engine = f"retry:{engine_choice}"

    succeeded_ids: list[int] = []
    skipped = [
        BatchScoreSkippedOut(score_id=sid, reason=reason) for sid, reason in skipped_pairs
    ]
    created_jobs: list[OMRJob] = []

    for score in candidates:
        score.omr_status = "pending"
        score.omr_message = f"已加入一键扫描队列（{engine_label}）"
        job = OMRJob(score_id=score.id, status="pending", progress=0, engine=job_engine)
        db.add(job)
        created_jobs.append(job)
        succeeded_ids.append(score.id)

    if created_jobs:
        db.commit()
        for job in created_jobs:
            db.refresh(job)
        enqueue_omr_jobs([job.id for job in created_jobs])

    if not succeeded_ids:
        msg = "当前没有剩余未扫描的乐谱"
    else:
        msg = f"已将 {len(succeeded_ids)} 首未扫描乐谱加入串行识别队列（{engine_label}）"
    if skipped:
        msg += f"，跳过 {len(skipped)} 首"
    return BatchScoreActionResponse(succeeded_ids=succeeded_ids, skipped=skipped, message=msg)


@app.post("/api/scores/batch/delete", response_model=BatchScoreActionResponse, tags=["scores"])
def batch_delete_scores(
    payload: BatchScoreIdsRequest,
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    unique_ids = list(dict.fromkeys(payload.score_ids))
    succeeded_ids: list[int] = []
    skipped: list[BatchScoreSkippedOut] = []

    for sid in unique_ids:
        score = db.query(Score).filter(Score.id == sid).first()
        if not score:
            skipped.append(BatchScoreSkippedOut(score_id=sid, reason="乐谱不存在"))
            continue

        try:
            _delete_score_assets_and_row(score, db)
            db.commit()
            succeeded_ids.append(sid)
        except Exception as exc:
            db.rollback()
            skipped.append(BatchScoreSkippedOut(score_id=sid, reason=f"删除失败: {exc}"))

    msg = f"已删除 {len(succeeded_ids)} 首乐谱"
    if skipped:
        msg += f"，跳过 {len(skipped)} 首"
    return BatchScoreActionResponse(succeeded_ids=succeeded_ids, skipped=skipped, message=msg)


@app.get("/api/scores/{score_id}/pdf", tags=["scores"])
def get_score_pdf(
    score_id: int,
    db: Session = Depends(get_db),
    current_user: User | None = Depends(get_current_user_optional),
):
    score = db.query(Score).filter(Score.id == score_id).first()
    if not score:
        raise HTTPException(status_code=404, detail="乐谱不存在")
    if not _can_view_score(score, current_user):
        raise HTTPException(status_code=403, detail="无权访问该乐谱 PDF")

    pdf_path = settings.pdf_dir / score.pdf_filename
    if not pdf_path.exists():
        raise HTTPException(status_code=404, detail="PDF 文件丢失")

    return FileResponse(
        path=str(pdf_path),
        media_type="application/pdf",
        filename=f"{score.title}.pdf",
    )


def _load_or_build_align_pack(score: Score, db: Session) -> dict:
    pack_path = _align_pack_path(score.id)
    target_pages = max(1, score.page_count or 1)

    if pack_path.exists():
        try:
            pack = json.loads(pack_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            pack = None
        if isinstance(pack, dict) and pack.get("chroma_frames"):
            source_path = (
                settings.align_dir / score.align_filename if score.align_filename else None
            )
            upgraded = upgrade_legacy_align_pack_if_needed(
                pack, source_path, score_id=score.id, page_count=target_pages
            )
            if upgraded is not None:
                pack_path.write_text(json.dumps(upgraded, ensure_ascii=False), encoding="utf-8")
                return upgraded
            if int(pack.get("page_count", 0)) != target_pages:
                pack = reanchor_alignment_pack(pack, target_pages)
                pack_path.write_text(json.dumps(pack, ensure_ascii=False), encoding="utf-8")
            return pack

    if not score.align_filename:
        raise HTTPException(status_code=404, detail="该乐谱尚未绑定对齐轨")

    source_path = settings.align_dir / score.align_filename
    if not source_path.exists():
        raise HTTPException(status_code=404, detail="对齐轨源文件丢失，请重新上传")

    try:
        pack = build_alignment_pack(
            source_path=source_path,
            score_id=score.id,
            page_count=target_pages,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    pack_path.write_text(json.dumps(pack, ensure_ascii=False), encoding="utf-8")
    if score.omr_status != "ready":
        score.omr_status = "ready"
        score.omr_message = f"对齐特征包已就绪（共 {pack['total_measures']} 小节）"
        db.commit()
    return pack


@app.get("/api/scores/{score_id}/align-pack", response_model=AlignmentPackOut, tags=["scores"])
def get_score_align_pack(
    score_id: int,
    db: Session = Depends(get_db),
    current_user: User | None = Depends(get_current_user_optional),
):
    score = db.query(Score).filter(Score.id == score_id).first()
    if not score:
        raise HTTPException(status_code=404, detail="乐谱不存在")
    if not _can_view_score(score, current_user):
        raise HTTPException(status_code=403, detail="无权访问该乐谱对齐数据")

    pack = _load_or_build_align_pack(score, db)
    return AlignmentPackOut.model_validate(pack)


@app.post("/api/scores/{score_id}/align", response_model=ScoreOut, tags=["scores"])
async def upload_score_align_track(
    score_id: int,
    align_file: UploadFile = File(...),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin),
):
    score = db.query(Score).filter(Score.id == score_id).first()
    if not score:
        raise HTTPException(status_code=404, detail="乐谱不存在")

    if not align_file.filename:
        raise HTTPException(status_code=400, detail="请选择对齐轨文件")

    ext = Path(align_file.filename).suffix.lower()
    if ext not in (".mid", ".midi", ".musicxml", ".xml", ".mxl", ".json"):
        raise HTTPException(
            status_code=400,
            detail="对齐轨仅支持 .mid / .midi / .musicxml / .xml / .mxl / .json",
        )

    content = await align_file.read()
    if len(content) == 0:
        raise HTTPException(status_code=400, detail="上传的对齐轨文件为空")

    new_align_name = f"{uuid.uuid4().hex}{ext}"
    new_align_path = settings.align_dir / new_align_name
    new_align_path.write_bytes(content)

    try:
        pack = build_alignment_pack(
            source_path=new_align_path,
            score_id=score.id,
            page_count=max(1, score.page_count or 1),
        )
    except Exception as exc:
        new_align_path.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail=f"对齐轨解析失败: {exc}") from exc

    old_align_name = score.align_filename
    pack_path = _align_pack_path(score.id)
    pack_path.write_text(json.dumps(pack, ensure_ascii=False), encoding="utf-8")

    score.align_filename = new_align_name
    score.omr_status = "ready"
    score.omr_message = f"对齐特征包已就绪（共 {pack['total_measures']} 小节）"
    score.updated_at = datetime.now(timezone.utc)
    db.commit()
    db.refresh(score)

    if old_align_name and old_align_name != new_align_name:
        (settings.align_dir / old_align_name).unlink(missing_ok=True)

    lib_entry = (
        db.query(UserLibrary)
        .filter(UserLibrary.user_id == current_user.id, UserLibrary.score_id == score_id)
        .first()
    )
    return _serialize_score(score, lib_entry)


@app.put("/api/scores/{score_id}/align-anchors", response_model=AlignmentPackOut, tags=["scores"])
def update_score_align_anchors(
    score_id: int,
    payload: AlignAnchorsUpdate,
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    score = db.query(Score).filter(Score.id == score_id).first()
    if not score:
        raise HTTPException(status_code=404, detail="乐谱不存在")

    pack = _load_or_build_align_pack(score, db)
    target_pages = max(1, score.page_count or 1)
    try:
        updated_pack = reanchor_alignment_pack(
            pack=pack,
            page_count=target_pages,
            page_start_measures=payload.page_start_measures,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    _align_pack_path(score.id).write_text(
        json.dumps(updated_pack, ensure_ascii=False), encoding="utf-8"
    )
    score.updated_at = datetime.now(timezone.utc)
    db.commit()
    return AlignmentPackOut.model_validate(updated_pack)


@app.get("/api/scores/{score_id}/layout", response_model=ScoreLayoutOut, tags=["scores"])
def get_score_layout(
    score_id: int,
    db: Session = Depends(get_db),
    current_user: User | None = Depends(get_current_user_optional),
):
    score = db.query(Score).filter(Score.id == score_id).first()
    if not score:
        raise HTTPException(status_code=404, detail="乐谱不存在")
    if not _can_view_score(score, current_user):
        raise HTTPException(status_code=403, detail="无权访问该乐谱布局")

    path = _layout_path(score.id)
    if path.exists():
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return ScoreLayoutOut.model_validate(data)
        except (json.JSONDecodeError, ValueError):
            pass

    return ScoreLayoutOut(
        score_id=score.id,
        layout_version=5,
        page_count=max(1, score.page_count or 1),
        pages=[],
    )


@app.put("/api/scores/{score_id}/layout", response_model=ScoreLayoutOut, tags=["scores"])
def update_score_layout(
    score_id: int,
    payload: ScoreLayoutUpdate,
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    score = db.query(Score).filter(Score.id == score_id).first()
    if not score:
        raise HTTPException(status_code=404, detail="乐谱不存在")

    for page_item in payload.pages:
        for sys_box in page_item.systems:
            if sys_box.bottom <= sys_box.top:
                raise HTTPException(
                    status_code=400,
                    detail=f"第 {page_item.page} 页第 {sys_box.system_index + 1} 行坐标无效：bottom 必须大于 top",
                )
            if sys_box.right <= sys_box.left:
                raise HTTPException(
                    status_code=400,
                    detail=f"第 {page_item.page} 页第 {sys_box.system_index + 1} 行坐标无效：right 必须大于 left",
                )
            if sys_box.barlines is not None:
                for bx in sys_box.barlines:
                    if not (0.0 <= bx <= 1.0):
                        raise HTTPException(
                            status_code=400,
                            detail=f"第 {page_item.page} 页第 {sys_box.system_index + 1} 行小节线坐标无效：必须在 0..1 之间",
                        )

    sorted_pages = []
    for page_item in sorted(payload.pages, key=lambda p: p.page):
        sorted_systems = sorted(page_item.systems, key=lambda s: s.system_index)
        sorted_pages.append(
            page_item.model_copy(update={"systems": sorted_systems})
        )

    out = ScoreLayoutOut(
        score_id=score.id,
        layout_version=payload.layout_version,
        page_count=payload.page_count,
        pages=sorted_pages,
    )
    _layout_path(score.id).write_text(
        json.dumps(out.model_dump(), ensure_ascii=False), encoding="utf-8"
    )
    score.updated_at = datetime.now(timezone.utc)
    db.commit()
    return out


@app.post("/api/scores/{score_id}/omr/retry", response_model=OMRJobOut, tags=["omr"])
def retry_omr(
    score_id: int,
    background_tasks: BackgroundTasks,
    engine: OmrEngineChoice = Query(default="auto"),
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    score = db.query(Score).filter(Score.id == score_id).first()
    if not score:
        raise HTTPException(status_code=404, detail="乐谱不存在")

    engine_label = {"auto": "自动对比", "homr": "Homr", "audiveris": "Audiveris"}.get(engine, engine)
    score.omr_status = "pending"
    score.omr_message = f"已重新加入识别队列（{engine_label}）"
    job = OMRJob(score_id=score.id, status="pending", progress=0, engine=f"retry:{engine}")
    db.add(job)
    db.commit()
    db.refresh(job)

    background_tasks.add_task(enqueue_omr_job, job.id)
    return OMRJobOut.model_validate(job)


@app.post("/api/scores/{score_id}/omr/vlm-repair", tags=["omr"])
def vlm_repair_score(
    score_id: int,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    score = db.query(Score).filter(Score.id == score_id).first()
    if not score:
        raise HTTPException(status_code=404, detail="乐谱不存在")
    try:
        result = run_vlm_repair_for_score(db, score)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except OMREngineError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"VLM 补刀失败: {exc}") from exc

    lib_entry = (
        db.query(UserLibrary)
        .filter(UserLibrary.user_id == admin.id, UserLibrary.score_id == score_id)
        .first()
    )
    result["score"] = _serialize_score(score, lib_entry)
    return result


@app.post("/api/scores/{score_id}/omr/cancel", tags=["omr"])
def cancel_score_omr(
    score_id: int,
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    score = db.query(Score).filter(Score.id == score_id).first()
    if not score:
        raise HTTPException(status_code=404, detail="乐谱不存在")
    return cancel_score_omr_jobs(db, score_id)


@app.post("/api/omr/cancel-all", tags=["omr"])
def cancel_all_omr(
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    return cancel_all_omr_jobs(db, owner_id=None)


@app.get("/api/scores/{score_id}/omr/jobs", response_model=list[OMRJobOut], tags=["omr"])
def list_score_omr_jobs(
    score_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    score = db.query(Score).filter(Score.id == score_id).first()
    if not score:
        raise HTTPException(status_code=404, detail="乐谱不存在")
    if not _can_view_score(score, current_user):
        raise HTTPException(status_code=403, detail="无权查看")
    jobs = (
        db.query(OMRJob)
        .filter(OMRJob.score_id == score_id)
        .order_by(OMRJob.created_at.desc())
        .all()
    )
    return [OMRJobOut.model_validate(j) for j in jobs]


@app.get("/api/omr/status", tags=["omr"])
def get_omr_service_status(
    _current_user: User = Depends(get_current_user),
):
    info = check_omr_service_health(settings.omr_service_url)
    info["pdftoppm_available"] = has_pdftoppm()
    return info


@app.get("/api/scores/{score_id}/omr/preview/{page_num}", tags=["omr"])
def get_score_omr_preview_page(
    score_id: int,
    page_num: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    score = db.query(Score).filter(Score.id == score_id).first()
    if not score:
        raise HTTPException(status_code=404, detail="乐谱不存在")
    if not _can_view_score(score, current_user):
        raise HTTPException(status_code=403, detail="无权查看")
    total = max(1, int(score.page_count or 1))
    if page_num < 1 or page_num > total:
        raise HTTPException(status_code=400, detail=f"页码超出范围（1..{total}）")

    clean_png = settings.omr_work_dir / f"score_{score.id}" / "clean" / f"page-{page_num:03d}.png"
    if not clean_png.exists():
        raise HTTPException(
            status_code=404,
            detail="尚未生成该页预处理图（请先配置并执行 OMR 识别任务）",
        )
    return FileResponse(path=str(clean_png), media_type="image/png")


# ---------- External Score Search & Import ----------


def _derive_title_from_url(url: str) -> str:
    path = urllib.parse.unquote(urllib.parse.urlsplit(url).path)
    stem = Path(path).stem
    stem = re.sub(r"[-_]+", " ", stem)
    stem = re.sub(r"\s+", " ", stem).strip()
    return stem[:200] if stem else "未命名乐谱"


def _build_dedup_response(
    score: Score,
    db: Session,
    current_user: User,
    add_to_library: bool,
) -> ExternalImportResponse:
    lib_entry = (
        db.query(UserLibrary)
        .filter(UserLibrary.user_id == current_user.id, UserLibrary.score_id == score.id)
        .first()
    )
    if add_to_library and not lib_entry:
        lib_entry = UserLibrary(user_id=current_user.id, score_id=score.id)
        db.add(lib_entry)
        db.commit()
        db.refresh(lib_entry)
    return ExternalImportResponse(
        score=_serialize_score(score, lib_entry),
        deduplicated=True,
        align_status=("ready" if score.align_filename else "none"),
        message=f"《{score.title}》已在曲库中，已直接为你打开",
    )


@app.get("/api/external/search", response_model=ExternalSearchResponse, tags=["external"])
def external_search_scores(
    source: str = Query(default="mutopia", pattern="^(mutopia)$"),
    q: str = Query(..., min_length=1, max_length=120),
    limit: int = Query(default=15, ge=1, le=30),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin),
):
    try:
        raw_items = search_mutopia(q, limit=limit)
    except (UnsafeURLError, ValueError) as exc:
        if isinstance(exc, DownloadError):
            raise HTTPException(status_code=502, detail=str(exc)) from exc
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    items: list[ExternalSearchItem] = []
    for item in raw_items:
        dup_id = find_duplicate(make_mutopia_key(item.external_id), db)
        visible_dup_id: int | None = None
        if dup_id is not None:
            existing = db.query(Score).filter(Score.id == dup_id).first()
            if existing and _can_view_score(existing, current_user):
                visible_dup_id = existing.id

        align_kind = item.align_kind if item.align_kind in ("midi", "midi_zip", "none") else "none"
        items.append(
            ExternalSearchItem(
                source="mutopia",
                external_id=item.external_id,
                title=item.title,
                composer=item.composer,
                opus=item.opus,
                instrument=item.instrument,
                style=item.style,
                pdf_url=item.pdf_url,
                align_url=item.align_url,
                align_kind=align_kind,
                info_url=item.info_url,
                already_imported_score_id=visible_dup_id,
            )
        )

    return ExternalSearchResponse(source="mutopia", query=q.strip(), items=items)


@app.post(
    "/api/external/import",
    response_model=ExternalImportResponse,
    status_code=status.HTTP_201_CREATED,
    tags=["external"],
)
def external_import_score(
    payload: ExternalImportRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin),
):
    source = payload.source
    external_id = (payload.external_id or "").strip()
    pdf_url = (payload.pdf_url or "").strip()
    align_url = (payload.align_url or "").strip() or None
    title = (payload.title or "").strip()
    composer = (payload.composer or "").strip()
    extra_tags = _split_tags(_join_tags(payload.tags))

    if source == "mutopia":
        if not external_id or not external_id.isdigit():
            raise HTTPException(status_code=400, detail="Mutopia 导入需要有效的数字 external_id")

        dedup_key = make_mutopia_key(external_id)
        if not payload.force_duplicate:
            dup_id = find_duplicate(dedup_key, db)
            if dup_id is not None:
                existing = db.query(Score).filter(Score.id == dup_id).first()
                if existing and _can_view_score(existing, current_user):
                    return _build_dedup_response(existing, db, current_user, payload.add_to_library)

        if pdf_url:
            if not is_mutopia_url(pdf_url):
                raise HTTPException(status_code=400, detail="Mutopia PDF 链接必须来自 mutopiaproject.org")
            if align_url and not is_mutopia_url(align_url):
                raise HTTPException(status_code=400, detail="Mutopia 对齐轨链接必须来自 mutopiaproject.org")
            if not title:
                try:
                    piece = fetch_mutopia_piece(external_id)
                    title = piece.title
                    composer = composer or piece.composer
                    if piece.style and piece.style not in extra_tags:
                        extra_tags.append(piece.style)
                except (UnsafeURLError, ValueError) as exc:
                    if isinstance(exc, DownloadError):
                        raise HTTPException(status_code=502, detail=str(exc)) from exc
                    raise HTTPException(status_code=400, detail=str(exc)) from exc
        else:
            try:
                piece = fetch_mutopia_piece(external_id)
            except (UnsafeURLError, ValueError) as exc:
                if isinstance(exc, DownloadError):
                    raise HTTPException(status_code=502, detail=str(exc)) from exc
                raise HTTPException(status_code=400, detail=str(exc)) from exc
            pdf_url = piece.pdf_url
            align_url = align_url or piece.align_url
            title = title or piece.title
            composer = composer or piece.composer
            if piece.style and piece.style not in extra_tags:
                extra_tags.append(piece.style)

        if "Mutopia" not in extra_tags:
            extra_tags.append("Mutopia")
        title = title or f"Mutopia #{external_id}"
    else:
        if not pdf_url:
            raise HTTPException(status_code=400, detail="直链导入必须提供 PDF URL")
        try:
            pdf_url = validate_external_url(pdf_url)
            if align_url:
                align_url = validate_external_url(align_url)
        except DownloadError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc
        except UnsafeURLError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

        dedup_key = make_url_key(pdf_url, align_url or "")
        if not payload.force_duplicate:
            dup_id = find_duplicate(dedup_key, db)
            if dup_id is not None:
                existing = db.query(Score).filter(Score.id == dup_id).first()
                if existing and _can_view_score(existing, current_user):
                    return _build_dedup_response(existing, db, current_user, payload.add_to_library)

        title = title or _derive_title_from_url(pdf_url)

    # Download & validate PDF
    try:
        pdf_raw, final_pdf_url, _pdf_ctype = fetch_bytes(
            pdf_url, max_bytes=settings.max_pdf_bytes
        )
        pdf_bytes = extract_or_merge_pdf(pdf_raw, final_pdf_url)
    except DownloadError as exc:
        raise HTTPException(status_code=502, detail=f"PDF 下载失败：{exc}") from exc
    except (UnsafeURLError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=f"PDF 校验失败：{exc}") from exc

    settings.pdf_dir.mkdir(parents=True, exist_ok=True)
    settings.align_dir.mkdir(parents=True, exist_ok=True)

    pdf_name = f"{uuid.uuid4().hex}.pdf"
    pdf_path = settings.pdf_dir / pdf_name
    pdf_path.write_bytes(pdf_bytes)

    page_count = 1
    try:
        reader = PdfReader(str(pdf_path))
        page_count = max(1, len(reader.pages))
    except Exception:
        page_count = 1

    align_name: str | None = None
    align_path: Path | None = None
    align_pack: dict | None = None
    align_status = "none"
    align_err_msg = ""

    if align_url:
        try:
            align_raw, final_align_url, _align_ctype = fetch_bytes(
                align_url, max_bytes=settings.max_align_bytes
            )
            align_ext, align_bytes = detect_and_validate_align_bytes(
                align_raw, final_align_url
            )
            align_name = f"{uuid.uuid4().hex}{align_ext}"
            align_path = settings.align_dir / align_name
            align_path.write_bytes(align_bytes)

            align_pack = build_alignment_pack(
                source_path=align_path,
                score_id=0,
                page_count=page_count,
            )
            align_status = "ready"
        except DownloadError as exc:
            if align_path is not None:
                align_path.unlink(missing_ok=True)
            align_name = None
            align_path = None
            if source == "url":
                pdf_path.unlink(missing_ok=True)
                raise HTTPException(status_code=502, detail=f"对齐轨下载失败：{exc}") from exc
            align_status = "failed"
            align_err_msg = str(exc)
        except (UnsafeURLError, ValueError) as exc:
            if align_path is not None:
                align_path.unlink(missing_ok=True)
            align_name = None
            align_path = None
            if source == "url":
                pdf_path.unlink(missing_ok=True)
                raise HTTPException(status_code=400, detail=f"对齐轨校验/解析失败：{exc}") from exc
            align_status = "failed"
            align_err_msg = str(exc)
        except Exception as exc:
            if align_path is not None:
                align_path.unlink(missing_ok=True)
            align_name = None
            align_path = None
            if source == "url":
                pdf_path.unlink(missing_ok=True)
                raise HTTPException(status_code=400, detail=f"对齐轨解析失败：{exc}") from exc
            align_status = "failed"
            align_err_msg = str(exc)

    if align_status == "ready" and align_pack is not None:
        omr_status = "ready"
        omr_message = f"外部导入完成，对齐特征包已就绪（共 {align_pack['total_measures']} 小节）"
        resp_message = f"已导入《{title}》并生成对齐特征包（共 {align_pack['total_measures']} 小节）"
    elif align_status == "failed":
        omr_status = "manual_only"
        omr_message = f"已导入 PDF（对齐轨失败：{align_err_msg}）"
        resp_message = f"已导入《{title}》PDF，但对齐轨下载/解析失败：{align_err_msg}"
    else:
        omr_status = "manual_only"
        omr_message = "外部 PDF 已入库（无对齐轨，可手动绑定 .mid/.musicxml 启用精准跟弹）"
        resp_message = f"已导入《{title}》（仅 PDF，未附带对齐轨）"

    score = Score(
        title=title[:200],
        composer=composer[:160],
        tags=_join_tags(extra_tags),
        key_signature=payload.key_signature.strip(),
        difficulty=payload.difficulty.strip(),
        page_count=page_count,
        pdf_filename=pdf_name,
        align_filename=align_name,
        omr_status=omr_status,
        omr_message=omr_message,
        visibility=payload.visibility,
        uploaded_by=current_user.id,
    )
    db.add(score)
    db.commit()
    db.refresh(score)

    if align_status == "ready" and align_pack is not None:
        align_pack["score_id"] = score.id
        _align_pack_path(score.id).write_text(
            json.dumps(align_pack, ensure_ascii=False), encoding="utf-8"
        )

    lib_entry: UserLibrary | None = None
    if payload.add_to_library:
        lib_entry = UserLibrary(user_id=current_user.id, score_id=score.id)
        db.add(lib_entry)

    job = OMRJob(
        score_id=score.id,
        status="ready",
        progress=100,
        engine="external-import-v1",
        error_message=align_err_msg,
    )
    db.add(job)
    db.commit()
    if lib_entry is not None:
        db.refresh(lib_entry)

    record_source(
        dedup_key,
        score.id,
        source=source,
        external_id=external_id,
        pdf_url=pdf_url,
        align_url=align_url or "",
    )

    return ExternalImportResponse(
        score=_serialize_score(score, lib_entry),
        deduplicated=False,
        align_status=align_status,
        message=resp_message,
    )


# ---------- Songbook Auto-Splitter ----------

_BOOK_SESSION_ID_RE = re.compile(r"^[a-f0-9]{16,64}$")


def _cleanup_stale_book_sessions(max_age_hours: int = 24) -> None:
    sess_dir = settings.book_sessions_dir
    if not sess_dir.exists():
        return
    cutoff = datetime.now(timezone.utc).timestamp() - max_age_hours * 3600
    for meta_path in sess_dir.glob("*.json"):
        try:
            if meta_path.stat().st_mtime >= cutoff:
                continue
            data = json.loads(meta_path.read_text(encoding="utf-8"))
            if isinstance(data, dict) and data.get("source_type") == "upload":
                src = Path(str(data.get("source_path") or ""))
                if src.exists() and src.resolve().parent == sess_dir.resolve():
                    src.unlink(missing_ok=True)
            meta_path.unlink(missing_ok=True)
        except Exception:
            continue


def _save_book_session(session_id: str, data: dict) -> None:
    settings.book_sessions_dir.mkdir(parents=True, exist_ok=True)
    meta_path = settings.book_sessions_dir / f"{session_id}.json"
    meta_path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")


def _load_book_session(session_id: str, current_user: User) -> dict:
    if not _BOOK_SESSION_ID_RE.match(session_id or ""):
        raise HTTPException(status_code=400, detail="无效的拆书会话 ID")
    meta_path = settings.book_sessions_dir / f"{session_id}.json"
    if not meta_path.exists():
        raise HTTPException(status_code=404, detail="拆书会话不存在或已过期，请重新分析")
    try:
        data = json.loads(meta_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise HTTPException(status_code=500, detail="拆书会话数据损坏") from exc
    if not isinstance(data, dict):
        raise HTTPException(status_code=500, detail="拆书会话格式无效")
    if current_user.role != "admin" and data.get("user_id") != current_user.id:
        raise HTTPException(status_code=403, detail="无权访问该拆书会话")
    src = Path(str(data.get("source_path") or ""))
    if not src.exists():
        raise HTTPException(status_code=404, detail="源 PDF 文件已不存在，请重新扫描或上传")
    return data


def _delete_book_session(session_id: str, session: dict) -> None:
    sess_dir = settings.book_sessions_dir.resolve()
    meta_path = settings.book_sessions_dir / f"{session_id}.json"
    meta_path.unlink(missing_ok=True)
    if session.get("source_type") == "upload":
        src = Path(str(session.get("source_path") or ""))
        try:
            if src.exists() and src.resolve().parent == sess_dir:
                src.unlink(missing_ok=True)
        except Exception:
            pass


def _pieces_to_schema(pieces: list) -> list[BookPieceCandidateOut]:
    return [
        BookPieceCandidateOut(
            id=p.id,
            title=p.title,
            composer=p.composer,
            key_signature=p.key_signature,
            start_page=p.start_page,
            end_page=p.end_page,
            include=p.include,
            is_front_matter=p.is_front_matter,
            confidence=p.confidence,
            reason=p.reason,
        )
        for p in pieces
    ]


@app.get("/api/books/inbox", response_model=list[BookInboxFileOut], tags=["books"])
def list_book_inbox(
    _current_user: User = Depends(require_admin),
):
    settings.inbox_dir.mkdir(parents=True, exist_ok=True)
    items: list[tuple[float, BookInboxFileOut]] = []
    for entry in settings.inbox_dir.iterdir():
        if not entry.is_file() or entry.suffix.lower() != ".pdf":
            continue
        stat = entry.stat()
        mod_iso = datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc).isoformat()
        items.append(
            (
                stat.st_mtime,
                BookInboxFileOut(
                    filename=entry.name,
                    size_bytes=stat.st_size,
                    modified_at=mod_iso,
                ),
            )
        )
    items.sort(key=lambda pair: pair[0], reverse=True)
    return [item for _ts, item in items]


@app.post("/api/books/analyze-inbox", response_model=BookAnalyzeResponse, tags=["books"])
def analyze_inbox_book(
    payload: BookAnalyzeInboxRequest,
    current_user: User = Depends(require_admin),
):
    _cleanup_stale_book_sessions()
    filename = payload.filename.strip()
    if (
        not filename
        or Path(filename).name != filename
        or ".." in filename
        or not filename.lower().endswith(".pdf")
    ):
        raise HTTPException(status_code=400, detail="无效的 PDF 文件名")

    inbox_root = settings.inbox_dir.resolve()
    target = (settings.inbox_dir / filename).resolve()
    if target.parent != inbox_root or not target.is_file():
        raise HTTPException(status_code=404, detail="inbox 目录中未找到该 PDF 文件")

    try:
        page_count, method, pieces = analyze_pdf_book(target)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"解析 PDF 失败：{exc}") from exc

    if page_count <= 0:
        raise HTTPException(status_code=400, detail="该 PDF 不包含任何页面")

    session_id = uuid.uuid4().hex
    _save_book_session(
        session_id,
        {
            "session_id": session_id,
            "user_id": current_user.id,
            "source_type": "inbox",
            "source_name": filename,
            "source_path": str(target),
            "page_count": page_count,
            "created_at": datetime.now(timezone.utc).isoformat(),
        },
    )
    return BookAnalyzeResponse(
        session_id=session_id,
        source_type="inbox",
        source_name=filename,
        page_count=page_count,
        detected_method=method,
        pieces=_pieces_to_schema(pieces),
    )


@app.post("/api/books/analyze-upload", response_model=BookAnalyzeResponse, tags=["books"])
async def analyze_uploaded_book(
    pdf_file: UploadFile = File(...),
    current_user: User = Depends(require_admin),
):
    _cleanup_stale_book_sessions()
    if not pdf_file.filename or not pdf_file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="请上传 PDF 格式的曲集文件")

    settings.book_sessions_dir.mkdir(parents=True, exist_ok=True)
    session_id = uuid.uuid4().hex
    temp_pdf = settings.book_sessions_dir / f"{session_id}.pdf"
    total_written = 0
    header_sample = bytearray()
    chunk_size = 1024 * 1024

    try:
        with temp_pdf.open("wb") as out_fh:
            while True:
                chunk = await pdf_file.read(chunk_size)
                if not chunk:
                    break
                if len(header_sample) < 1024:
                    need = 1024 - len(header_sample)
                    header_sample.extend(chunk[:need])
                total_written += len(chunk)
                if total_written > settings.max_book_pdf_bytes:
                    raise HTTPException(
                        status_code=400,
                        detail=f"曲集 PDF 超过体积限制（最大 {settings.max_book_pdf_bytes // (1024 * 1024)} MB）",
                    )
                out_fh.write(chunk)
    except HTTPException:
        temp_pdf.unlink(missing_ok=True)
        raise
    except Exception as exc:
        temp_pdf.unlink(missing_ok=True)
        raise HTTPException(status_code=500, detail=f"保存上传曲集失败：{exc}") from exc

    if total_written == 0 or b"%PDF-" not in bytes(header_sample):
        temp_pdf.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail="上传文件不是有效的 PDF 文件")

    try:
        page_count, method, pieces = analyze_pdf_book(temp_pdf)
    except Exception as exc:
        temp_pdf.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail=f"解析 PDF 失败：{exc}") from exc

    if page_count <= 0:
        temp_pdf.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail="该 PDF 不包含任何页面")

    _save_book_session(
        session_id,
        {
            "session_id": session_id,
            "user_id": current_user.id,
            "source_type": "upload",
            "source_name": Path(pdf_file.filename).name,
            "source_path": str(temp_pdf),
            "page_count": page_count,
            "created_at": datetime.now(timezone.utc).isoformat(),
        },
    )
    return BookAnalyzeResponse(
        session_id=session_id,
        source_type="upload",
        source_name=Path(pdf_file.filename).name,
        page_count=page_count,
        detected_method=method,
        pieces=_pieces_to_schema(pieces),
    )


@app.get("/api/books/sessions/{session_id}/page/{page_num}/pdf", tags=["books"])
def preview_book_session_page(
    session_id: str,
    page_num: int,
    current_user: User = Depends(require_admin),
):
    session = _load_book_session(session_id, current_user)
    src = Path(str(session["source_path"]))
    try:
        pdf_bytes = extract_single_page_pdf_bytes(src, page_num)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={"Cache-Control": "private, max-age=300"},
    )


@app.post(
    "/api/books/sessions/{session_id}/commit",
    response_model=BookCommitResponse,
    status_code=status.HTTP_201_CREATED,
    tags=["books"],
)
def commit_book_split(
    session_id: str,
    payload: BookCommitRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin),
):
    session = _load_book_session(session_id, current_user)
    src = Path(str(session["source_path"]))
    total_pages = int(session.get("page_count") or 0)

    for idx, piece in enumerate(payload.pieces, start=1):
        if piece.start_page < 1 or piece.end_page < piece.start_page or piece.end_page > total_pages:
            raise HTTPException(
                status_code=400,
                detail=f"第 {idx} 首《{piece.title}》页码范围无效：{piece.start_page}-{piece.end_page}（共 {total_pages} 页）",
            )

    settings.pdf_dir.mkdir(parents=True, exist_ok=True)
    created_files: list[Path] = []
    created_scores: list[Score] = []
    lib_entries: dict[int, UserLibrary] = {}

    try:
        reader = PdfReader(str(src))
        book_tag = payload.book_tag.strip()
        default_composer = payload.default_composer.strip()

        for piece in payload.pieces:
            pdf_name = f"{uuid.uuid4().hex}.pdf"
            out_path = settings.pdf_dir / pdf_name
            pages_written = slice_pdf_to_file(reader, piece.start_page, piece.end_page, out_path)
            created_files.append(out_path)

            merged_tags: list[str] = []
            if book_tag:
                merged_tags.append(book_tag)
            for t in _split_tags(_join_tags(piece.tags)):
                if t not in merged_tags:
                    merged_tags.append(t)

            score = Score(
                title=piece.title.strip()[:200],
                composer=(piece.composer.strip() or default_composer)[:160],
                tags=_join_tags(merged_tags),
                key_signature=piece.key_signature.strip()[:32],
                difficulty="",
                page_count=pages_written,
                pdf_filename=pdf_name,
                align_filename=None,
                omr_status="manual_only",
                omr_message="从曲集拆分入库（可绑定对齐轨或待 P2 OMR 识别）",
                visibility=payload.visibility,
                uploaded_by=current_user.id,
            )
            db.add(score)
            db.flush()
            created_scores.append(score)

            if payload.add_to_library:
                entry = UserLibrary(user_id=current_user.id, score_id=score.id)
                db.add(entry)
                lib_entries[score.id] = entry

            job = OMRJob(
                score_id=score.id,
                status="ready",
                progress=100,
                engine="book-split-v1",
            )
            db.add(job)

        db.commit()
        for score in created_scores:
            db.refresh(score)
    except HTTPException:
        db.rollback()
        for fp in created_files:
            fp.unlink(missing_ok=True)
        raise
    except Exception as exc:
        db.rollback()
        for fp in created_files:
            fp.unlink(missing_ok=True)
        raise HTTPException(status_code=500, detail=f"批量拆分入库失败：{exc}") from exc

    _delete_book_session(session_id, session)

    return BookCommitResponse(
        created_count=len(created_scores),
        scores=[_serialize_score(s, lib_entries.get(s.id)) for s in created_scores],
        message=f"已从《{session.get('source_name', '曲集')}》拆分入库 {len(created_scores)} 首乐谱",
    )


@app.delete("/api/books/sessions/{session_id}", tags=["books"])
def cancel_book_session(
    session_id: str,
    current_user: User = Depends(require_admin),
):
    session = _load_book_session(session_id, current_user)
    _delete_book_session(session_id, session)
    return {"ok": True}


# ---------- Batch Score Import & Recognition ----------

def _cleanup_stale_batch_sessions(max_age_hours: int = 24) -> None:
    sess_dir = settings.batch_sessions_dir
    if not sess_dir.exists():
        return
    sess_resolved = sess_dir.resolve()
    cutoff = datetime.now(timezone.utc).timestamp() - max_age_hours * 3600
    for meta_path in sess_dir.glob("*.json"):
        try:
            if meta_path.stat().st_mtime >= cutoff:
                continue
            sid = meta_path.stem
            if _BOOK_SESSION_ID_RE.match(sid):
                work_dir = (sess_dir / sid).resolve()
                if work_dir.parent == sess_resolved and work_dir.is_dir():
                    shutil.rmtree(work_dir, ignore_errors=True)
            meta_path.unlink(missing_ok=True)
        except Exception:
            continue


def _save_batch_session(session_id: str, data: dict) -> None:
    settings.batch_sessions_dir.mkdir(parents=True, exist_ok=True)
    meta_path = settings.batch_sessions_dir / f"{session_id}.json"
    meta_path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")


def _load_batch_session(session_id: str, current_user: User) -> dict:
    if not _BOOK_SESSION_ID_RE.match(session_id or ""):
        raise HTTPException(status_code=400, detail="无效的批量导入会话 ID")
    meta_path = settings.batch_sessions_dir / f"{session_id}.json"
    if not meta_path.exists():
        raise HTTPException(status_code=404, detail="批量导入会话不存在或已过期，请重新扫描或上传")
    try:
        data = json.loads(meta_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise HTTPException(status_code=500, detail="批量导入会话数据损坏") from exc
    if not isinstance(data, dict):
        raise HTTPException(status_code=500, detail="批量导入会话格式无效")
    if current_user.role != "admin" and data.get("user_id") != current_user.id:
        raise HTTPException(status_code=403, detail="无权访问该批量导入会话")
    return data


def _delete_batch_session(session_id: str) -> None:
    sess_dir = settings.batch_sessions_dir
    if not sess_dir.exists():
        return
    sess_resolved = sess_dir.resolve()
    meta_path = sess_dir / f"{session_id}.json"
    meta_path.unlink(missing_ok=True)
    if _BOOK_SESSION_ID_RE.match(session_id or ""):
        work_dir = (sess_dir / session_id).resolve()
        try:
            if work_dir.parent == sess_resolved and work_dir.is_dir():
                shutil.rmtree(work_dir, ignore_errors=True)
        except Exception:
            pass


def _build_batch_analysis(
    *,
    session_id: str,
    source_type: str,
    source_label: str,
    suggested_batch_tag: str,
    paired_entries: list[PairedBatchEntry],
    skipped_files: list[str],
    db: Session,
    current_user: User,
) -> BatchAnalyzeResponse:
    visible_scores = db.query(Score).all()
    existing_by_title: dict[str, list[Score]] = {}
    for sc in visible_scores:
        if not _can_view_score(sc, current_user):
            continue
        key = normalize_title_for_dedup(sc.title)
        if key:
            existing_by_title.setdefault(key, []).append(sc)

    items: list[BatchCandidateItemOut] = []
    session_items: dict[str, dict] = {}
    paired_align_count = 0
    duplicate_count = 0
    clean_batch_tag = suggested_batch_tag.strip()

    for entry in paired_entries:
        try:
            pdf_info = inspect_single_pdf_first_page(entry.pdf_path)
        except Exception as exc:
            skipped_files.append(f"PDF 解析失败，已跳过: {entry.rel_path} ({exc})")
            continue

        page_count = int(pdf_info.get("page_count") or 0)
        if page_count <= 0:
            skipped_files.append(f"空 PDF（0 页），已跳过: {entry.rel_path}")
            continue

        fname_meta = parse_filename_metadata(entry.rel_path)
        resolved = resolve_item_metadata(fname_meta, pdf_info)

        tags: list[str] = []
        for ft in fname_meta.get("folder_tags", []):
            if clean_batch_tag and ft == clean_batch_tag:
                continue
            if ft not in tags:
                tags.append(ft)

        title = resolved["title"]
        dup_score_id: int | None = None
        dup_reason = ""
        include = True
        norm_title = normalize_title_for_dedup(title)
        matches = existing_by_title.get(norm_title, []) if norm_title else []
        if matches:
            exact_same_pages = next((m for m in matches if int(m.page_count or 0) == page_count), None)
            chosen = exact_same_pages or matches[0]
            dup_score_id = chosen.id
            duplicate_count += 1
            if exact_same_pages is not None:
                dup_reason = f"同名且同页数（#{chosen.id}）"
                include = False
            else:
                dup_reason = f"曲库存在同名曲目（#{chosen.id}，{chosen.page_count} 页）"

        paired_align_name = Path(entry.align_rel_path).name if entry.align_rel_path else None
        if entry.align_path is not None:
            paired_align_count += 1

        session_items[entry.item_id] = {
            "item_id": entry.item_id,
            "rel_path": entry.rel_path,
            "pdf_path": str(entry.pdf_path),
            "align_path": str(entry.align_path) if entry.align_path else None,
            "align_rel_path": entry.align_rel_path,
            "page_count": page_count,
        }

        items.append(
            BatchCandidateItemOut(
                item_id=entry.item_id,
                rel_path=entry.rel_path,
                title=title,
                detected_pdf_title=resolved["detected_pdf_title"],
                title_source=resolved["title_source"],
                composer=resolved["composer"],
                key_signature=resolved["key_signature"],
                difficulty="",
                tags=tags,
                page_count=page_count,
                pdf_size_bytes=entry.pdf_size_bytes,
                paired_align_name=paired_align_name,
                duplicate_score_id=dup_score_id,
                duplicate_reason=dup_reason,
                include=include,
                recognition_note=resolved["recognition_note"],
            )
        )

    if not items:
        _delete_batch_session(session_id)
        detail = "未发现可导入的有效 PDF 乐谱"
        if skipped_files:
            detail = f"{detail}（跳过 {len(skipped_files)} 项）"
        raise HTTPException(status_code=400, detail=detail)

    _save_batch_session(
        session_id,
        {
            "session_id": session_id,
            "user_id": current_user.id,
            "source_type": source_type,
            "source_label": source_label,
            "created_at": datetime.now(timezone.utc).isoformat(),
            "items": session_items,
        },
    )

    return BatchAnalyzeResponse(
        session_id=session_id,
        source_type=source_type,  # type: ignore[arg-type]
        source_label=source_label,
        suggested_batch_tag=clean_batch_tag[:80],
        items=items,
        skipped_files=skipped_files,
        total_pdf_count=len(items),
        paired_align_count=paired_align_count,
        duplicate_count=duplicate_count,
    )


@app.get("/api/batch/directory", response_model=BatchDirectoryInfoOut, tags=["batch"])
def get_batch_directory_info(
    _current_user: User = Depends(require_admin),
):
    info = list_server_batch_directory(settings.batch_import_dir)
    return BatchDirectoryInfoOut(
        display_path="/vol1/1000/Docker/piano/data/batch_import/",
        total_pdf_count=info["total_pdf_count"],
        total_align_count=info["total_align_count"],
        root_pdf_count=info["root_pdf_count"],
        root_align_count=info["root_align_count"],
        subdirs=[BatchSubdirOut(**d) for d in info["subdirs"]],
        zip_files=[BookInboxFileOut(**z) for z in info["zip_files"]],
    )


@app.post("/api/batch/analyze-files", response_model=BatchAnalyzeResponse, tags=["batch"])
async def analyze_batch_files(
    files: list[UploadFile] = File(...),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin),
):
    _cleanup_stale_batch_sessions()
    if not files:
        raise HTTPException(status_code=400, detail="请至少选择一个 PDF 文件")

    session_id = uuid.uuid4().hex
    work_dir = settings.batch_sessions_dir / session_id / "files"
    work_dir.mkdir(parents=True, exist_ok=True)

    raw_entries: list[BatchRawFile] = []
    skipped: list[str] = []
    total_written = 0
    file_counter = 0
    chunk_size = 1024 * 1024

    try:
        for upload in files:
            orig_name = normalize_rel_path(upload.filename or "")
            if is_ignored_entry(orig_name):
                continue

            ext = Path(orig_name).suffix.lower()
            if ext == ".pdf":
                kind = "pdf"
            elif ext in ALIGN_EXTENSIONS:
                kind = "align"
            else:
                skipped.append(f"不支持的文件格式，已跳过: {orig_name}")
                continue

            if file_counter >= settings.max_batch_files:
                skipped.append(f"已达到单批上限 {settings.max_batch_files} 个文件，后续文件已跳过")
                break

            file_counter += 1
            dest_path = work_dir / f"{file_counter:04d}{ext}"
            written = 0
            with dest_path.open("wb") as out_fh:
                while True:
                    chunk = await upload.read(chunk_size)
                    if not chunk:
                        break
                    written += len(chunk)
                    total_written += len(chunk)
                    if total_written > settings.max_batch_upload_bytes:
                        raise HTTPException(
                            status_code=400,
                            detail=f"批量上传总体积超过限制（最大 {settings.max_batch_upload_bytes // (1024 * 1024)} MB）",
                        )
                    out_fh.write(chunk)

            if kind == "pdf" and (written == 0 or not has_pdf_magic(dest_path)):
                dest_path.unlink(missing_ok=True)
                skipped.append(f"无效 PDF 文件头，已跳过: {orig_name}")
                continue

            raw_entries.append(
                BatchRawFile(
                    rel_path=orig_name,
                    file_path=dest_path,
                    size_bytes=written,
                    kind=kind,
                )
            )
    except HTTPException:
        _delete_batch_session(session_id)
        raise
    except Exception as exc:
        _delete_batch_session(session_id)
        raise HTTPException(status_code=500, detail=f"接收批量文件失败：{exc}") from exc

    paired, pair_skipped = pair_files_by_directory_and_stem(raw_entries)
    skipped.extend(pair_skipped)
    return _build_batch_analysis(
        session_id=session_id,
        source_type="files",
        source_label=f"多文件上传（共 {len(files)} 项）",
        suggested_batch_tag="",
        paired_entries=paired,
        skipped_files=skipped,
        db=db,
        current_user=current_user,
    )


@app.post("/api/batch/analyze-zip", response_model=BatchAnalyzeResponse, tags=["batch"])
async def analyze_batch_zip(
    zip_file: UploadFile = File(...),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin),
):
    _cleanup_stale_batch_sessions()
    if not zip_file.filename or not zip_file.filename.lower().endswith(".zip"):
        raise HTTPException(status_code=400, detail="请上传 .zip 格式的压缩包")

    session_id = uuid.uuid4().hex
    sess_subdir = settings.batch_sessions_dir / session_id
    sess_subdir.mkdir(parents=True, exist_ok=True)
    temp_zip = sess_subdir / "upload.zip"
    extracted_dir = sess_subdir / "extracted"
    total_written = 0
    chunk_size = 1024 * 1024

    try:
        with temp_zip.open("wb") as out_fh:
            while True:
                chunk = await zip_file.read(chunk_size)
                if not chunk:
                    break
                total_written += len(chunk)
                if total_written > settings.max_batch_upload_bytes:
                    raise HTTPException(
                        status_code=400,
                        detail=f"ZIP 压缩包超过体积限制（最大 {settings.max_batch_upload_bytes // (1024 * 1024)} MB）",
                    )
                out_fh.write(chunk)

        if total_written == 0:
            raise HTTPException(status_code=400, detail="上传的 ZIP 文件为空")

        try:
            raw_entries, skipped = extract_zip_to_dir(
                temp_zip,
                extracted_dir,
                max_total_bytes=settings.max_batch_uncompressed_bytes,
                max_files=settings.max_batch_files,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
    except HTTPException:
        _delete_batch_session(session_id)
        raise
    except Exception as exc:
        _delete_batch_session(session_id)
        raise HTTPException(status_code=500, detail=f"解压 ZIP 失败：{exc}") from exc
    finally:
        temp_zip.unlink(missing_ok=True)

    paired, pair_skipped = pair_files_by_directory_and_stem(raw_entries)
    skipped.extend(pair_skipped)
    zip_display_name = Path(zip_file.filename).name
    suggested_tag = Path(zip_display_name).stem.strip()[:80]
    return _build_batch_analysis(
        session_id=session_id,
        source_type="zip",
        source_label=f"ZIP：{zip_display_name}",
        suggested_batch_tag=suggested_tag,
        paired_entries=paired,
        skipped_files=skipped,
        db=db,
        current_user=current_user,
    )


@app.post("/api/batch/analyze-directory", response_model=BatchAnalyzeResponse, tags=["batch"])
def analyze_batch_directory(
    payload: BatchAnalyzeDirectoryRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin),
):
    _cleanup_stale_batch_sessions()
    session_id = uuid.uuid4().hex
    zip_name = (payload.zip_filename or "").strip()

    if zip_name:
        if (
            Path(zip_name).name != zip_name
            or ".." in zip_name
            or not zip_name.lower().endswith(".zip")
        ):
            raise HTTPException(status_code=400, detail="无效的 ZIP 文件名")
        root_resolved = settings.batch_import_dir.resolve()
        zip_path = (settings.batch_import_dir / zip_name).resolve()
        if zip_path.parent != root_resolved or not zip_path.is_file():
            raise HTTPException(status_code=404, detail="batch_import 目录中未找到该 ZIP 文件")

        extracted_dir = settings.batch_sessions_dir / session_id / "extracted"
        try:
            raw_entries, skipped = extract_zip_to_dir(
                zip_path,
                extracted_dir,
                max_total_bytes=settings.max_batch_uncompressed_bytes,
                max_files=settings.max_batch_files,
            )
        except ValueError as exc:
            _delete_batch_session(session_id)
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:
            _delete_batch_session(session_id)
            raise HTTPException(status_code=500, detail=f"解压服务端 ZIP 失败：{exc}") from exc

        paired, pair_skipped = pair_files_by_directory_and_stem(raw_entries)
        skipped.extend(pair_skipped)
        return _build_batch_analysis(
            session_id=session_id,
            source_type="directory_zip",
            source_label=f"服务端 ZIP：{zip_name}",
            suggested_batch_tag=Path(zip_name).stem.strip()[:80],
            paired_entries=paired,
            skipped_files=skipped,
            db=db,
            current_user=current_user,
        )

    subdir = normalize_rel_path(payload.subdir or "")
    try:
        raw_entries, skipped = scan_server_batch_dir(
            settings.batch_import_dir,
            subdir=subdir,
            max_files=settings.max_batch_files,
        )
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    paired, pair_skipped = pair_files_by_directory_and_stem(raw_entries)
    skipped.extend(pair_skipped)
    source_label = f"服务端目录：{subdir}" if subdir else "服务端目录：batch_import（全部）"
    suggested_tag = Path(subdir).name.strip()[:80] if subdir else ""
    return _build_batch_analysis(
        session_id=session_id,
        source_type="directory",
        source_label=source_label,
        suggested_batch_tag=suggested_tag,
        paired_entries=paired,
        skipped_files=skipped,
        db=db,
        current_user=current_user,
    )


@app.get("/api/batch/sessions/{session_id}/items/{item_id}/page/{page_num}/pdf", tags=["batch"])
def preview_batch_session_item_page(
    session_id: str,
    item_id: str,
    page_num: int,
    current_user: User = Depends(require_admin),
):
    session = _load_batch_session(session_id, current_user)
    items_map = session.get("items") or {}
    entry = items_map.get(item_id)
    if not isinstance(entry, dict):
        raise HTTPException(status_code=404, detail="批量会话中未找到该条目")
    src = Path(str(entry.get("pdf_path") or ""))
    if not src.exists():
        raise HTTPException(status_code=404, detail="源 PDF 文件已不存在")
    try:
        pdf_bytes = extract_single_page_pdf_bytes(src, page_num)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={"Cache-Control": "private, max-age=300"},
    )


@app.post(
    "/api/batch/sessions/{session_id}/commit",
    response_model=BatchCommitResponse,
    status_code=status.HTTP_201_CREATED,
    tags=["batch"],
)
def commit_batch_import(
    session_id: str,
    payload: BatchCommitRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin),
):
    session = _load_batch_session(session_id, current_user)
    items_map = session.get("items") or {}

    settings.pdf_dir.mkdir(parents=True, exist_ok=True)
    settings.align_dir.mkdir(parents=True, exist_ok=True)

    batch_tag = payload.batch_tag.strip()
    default_composer = payload.default_composer.strip()
    created_scores_out: list[ScoreOut] = []
    failed_items: list[BatchCommitFailedItemOut] = []
    align_ready_count = 0

    for item in payload.items:
        entry = items_map.get(item.item_id)
        if not isinstance(entry, dict):
            failed_items.append(
                BatchCommitFailedItemOut(
                    item_id=item.item_id,
                    title=item.title,
                    error="会话中未找到对应文件",
                )
            )
            continue

        src_pdf = Path(str(entry.get("pdf_path") or ""))
        if not src_pdf.exists():
            failed_items.append(
                BatchCommitFailedItemOut(
                    item_id=item.item_id,
                    title=item.title,
                    error="源 PDF 文件已丢失",
                )
            )
            continue

        out_pdf: Path | None = None
        out_align: Path | None = None
        out_pack: Path | None = None

        try:
            page_count = max(1, int(entry.get("page_count") or 1))
            pdf_name = f"{uuid.uuid4().hex}.pdf"
            out_pdf = settings.pdf_dir / pdf_name
            shutil.copyfile(src_pdf, out_pdf)

            merged_tags: list[str] = []
            if batch_tag:
                merged_tags.append(batch_tag)
            for t in _split_tags(_join_tags(item.tags)):
                if t not in merged_tags:
                    merged_tags.append(t)

            align_name: str | None = None
            omr_status = "manual_only"
            omr_message = "批量导入已就绪（可绑定对齐轨或待 P2 OMR 识别）"
            job_engine = "batch-import-v1"
            built_pack: dict | None = None

            src_align_str = entry.get("align_path")
            if src_align_str:
                src_align = Path(str(src_align_str))
                if src_align.exists():
                    align_ext = src_align.suffix.lower() or ".mid"
                    candidate_align_name = f"{uuid.uuid4().hex}{align_ext}"
                    out_align = settings.align_dir / candidate_align_name
                    shutil.copyfile(src_align, out_align)
                    try:
                        built_pack = build_alignment_pack(
                            source_path=out_align,
                            score_id=0,
                            page_count=page_count,
                        )
                        align_name = candidate_align_name
                    except Exception as align_exc:
                        out_align.unlink(missing_ok=True)
                        out_align = None
                        omr_message = f"PDF 已导入，但自动配对对齐轨编译失败：{align_exc}"

            score = Score(
                title=item.title.strip()[:200],
                composer=(item.composer.strip() or default_composer)[:160],
                tags=_join_tags(merged_tags),
                key_signature=item.key_signature.strip()[:32],
                difficulty=item.difficulty.strip()[:32],
                page_count=page_count,
                pdf_filename=pdf_name,
                align_filename=align_name,
                omr_status=omr_status,
                omr_message=omr_message,
                visibility=payload.visibility,
                uploaded_by=current_user.id,
            )
            db.add(score)
            db.flush()

            if built_pack is not None:
                built_pack["score_id"] = score.id
                out_pack = _align_pack_path(score.id)
                out_pack.write_text(json.dumps(built_pack, ensure_ascii=False), encoding="utf-8")
                score.omr_status = "ready"
                score.omr_message = f"批量导入并已生成对齐特征包（共 {built_pack['total_measures']} 小节）"
                job_engine = "align-v2"
                align_ready_count += 1

            lib_entry: UserLibrary | None = None
            if payload.add_to_library:
                lib_entry = UserLibrary(user_id=current_user.id, score_id=score.id)
                db.add(lib_entry)

            job = OMRJob(
                score_id=score.id,
                status="ready",
                progress=100,
                engine=job_engine,
            )
            db.add(job)
            db.commit()
            db.refresh(score)
            if lib_entry is not None:
                db.refresh(lib_entry)
            created_scores_out.append(_serialize_score(score, lib_entry))
        except Exception as exc:
            db.rollback()
            if out_pdf is not None:
                out_pdf.unlink(missing_ok=True)
            if out_align is not None:
                out_align.unlink(missing_ok=True)
            if out_pack is not None:
                out_pack.unlink(missing_ok=True)
            failed_items.append(
                BatchCommitFailedItemOut(
                    item_id=item.item_id,
                    title=item.title,
                    error=str(exc),
                )
            )

    _delete_batch_session(session_id)

    if not created_scores_out:
        first_err = failed_items[0].error if failed_items else "无有效曲目"
        raise HTTPException(status_code=500, detail=f"批量入库全部失败：{first_err}")

    msg = f"批量入库完成：成功 {len(created_scores_out)} 首"
    if align_ready_count > 0:
        msg += f"（其中 {align_ready_count} 首已自动绑定对齐轨）"
    if failed_items:
        msg += f"，失败 {len(failed_items)} 首"

    return BatchCommitResponse(
        created_count=len(created_scores_out),
        align_ready_count=align_ready_count,
        failed_items=failed_items,
        scores=created_scores_out,
        message=msg,
    )


@app.delete("/api/batch/sessions/{session_id}", tags=["batch"])
def cancel_batch_session(
    session_id: str,
    current_user: User = Depends(require_admin),
):
    _load_batch_session(session_id, current_user)
    _delete_batch_session(session_id)
    return {"ok": True}


# ---------- Personal Library ----------

@app.post("/api/library/{score_id}", response_model=ScoreOut, tags=["library"])
def add_to_library(
    score_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    score = db.query(Score).filter(Score.id == score_id).first()
    if not score:
        raise HTTPException(status_code=404, detail="乐谱不存在")
    if not _can_view_score(score, current_user):
        raise HTTPException(status_code=403, detail="无权入库该乐谱")

    entry = (
        db.query(UserLibrary)
        .filter(UserLibrary.user_id == current_user.id, UserLibrary.score_id == score_id)
        .first()
    )
    if not entry:
        entry = UserLibrary(user_id=current_user.id, score_id=score_id)
        db.add(entry)
        db.commit()
        db.refresh(entry)
    return _serialize_score(score, entry)


@app.delete("/api/library/{score_id}", tags=["library"])
def remove_from_library(
    score_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    entry = (
        db.query(UserLibrary)
        .filter(UserLibrary.user_id == current_user.id, UserLibrary.score_id == score_id)
        .first()
    )
    if entry:
        db.delete(entry)
        db.commit()
    return {"ok": True}


@app.patch("/api/library/{score_id}", response_model=ScoreOut, tags=["library"])
def update_library_preference(
    score_id: int,
    payload: LibraryPreferenceUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    score = db.query(Score).filter(Score.id == score_id).first()
    if not score:
        raise HTTPException(status_code=404, detail="乐谱不存在")
    if not _can_view_score(score, current_user):
        raise HTTPException(status_code=403, detail="无权操作")

    entry = (
        db.query(UserLibrary)
        .filter(UserLibrary.user_id == current_user.id, UserLibrary.score_id == score_id)
        .first()
    )
    if not entry:
        entry = UserLibrary(user_id=current_user.id, score_id=score_id)
        db.add(entry)

    if payload.preferred_turn_mode is not None:
        entry.preferred_turn_mode = payload.preferred_turn_mode
    if payload.last_page is not None:
        entry.last_page = min(payload.last_page, max(score.page_count, 1))
    if payload.notes is not None:
        entry.notes = payload.notes

    db.commit()
    db.refresh(entry)
    return _serialize_score(score, entry)


@app.get("/api/library/{score_id}/metronome", response_model=MetronomeSettingOut, tags=["library"])
def get_score_metronome_setting(
    score_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    score = db.query(Score).filter(Score.id == score_id).first()
    if not score or not _can_view_score(score, current_user):
        raise HTTPException(status_code=404, detail="乐谱不存在或无权访问")
    row = (
        db.query(UserScoreSetting)
        .filter(UserScoreSetting.user_id == current_user.id, UserScoreSetting.score_id == score_id)
        .first()
    )
    if not row:
        return MetronomeSettingOut()
    return MetronomeSettingOut(
        bpm=max(30, min(240, int(row.bpm or 90))),
        time_sig_num=row.time_sig_num if row.time_sig_num in (2, 3, 4, 6) else 4,
        time_sig_den=row.time_sig_den if row.time_sig_den in (4, 8) else 4,
        count_in_bars=row.count_in_bars if row.count_in_bars in (0, 1, 2) else 1,
        metronome_mode=(
            row.metronome_mode
            if row.metronome_mode in ("audio_visual", "visual_only", "count_in_then_visual")
            else "count_in_then_visual"
        ),
    )


@app.put("/api/library/{score_id}/metronome", response_model=MetronomeSettingOut, tags=["library"])
def update_score_metronome_setting(
    score_id: int,
    payload: MetronomeSettingUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    score = db.query(Score).filter(Score.id == score_id).first()
    if not score or not _can_view_score(score, current_user):
        raise HTTPException(status_code=404, detail="乐谱不存在或无权访问")
    row = (
        db.query(UserScoreSetting)
        .filter(UserScoreSetting.user_id == current_user.id, UserScoreSetting.score_id == score_id)
        .first()
    )
    if not row:
        row = UserScoreSetting(user_id=current_user.id, score_id=score_id)
        db.add(row)
    row.bpm = payload.bpm
    row.time_sig_num = payload.time_sig_num
    row.time_sig_den = payload.time_sig_den
    row.count_in_bars = payload.count_in_bars
    row.metronome_mode = payload.metronome_mode
    db.commit()
    db.refresh(row)
    return MetronomeSettingOut(
        bpm=row.bpm,
        time_sig_num=row.time_sig_num,
        time_sig_den=row.time_sig_den,
        count_in_bars=row.count_in_bars,
        metronome_mode=row.metronome_mode,
    )


# ---------- Practice Sessions (Reserved for future scoring) ----------

@app.post("/api/sessions", response_model=PracticeSessionOut, tags=["sessions"])
def create_practice_session(
    payload: PracticeSessionCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    score = db.query(Score).filter(Score.id == payload.score_id).first()
    if not score or not _can_view_score(score, current_user):
        raise HTTPException(status_code=404, detail="乐谱不存在或无权访问")

    if current_user.role == "admin":
        now = datetime.now(timezone.utc)
        return PracticeSessionOut(
            id=0,
            score_id=payload.score_id,
            user_id=current_user.id,
            started_at=now,
            ended_at=now,
            duration_seconds=0,
            metrics_json="{}",
        )

    session = PracticeSession(
        user_id=current_user.id,
        score_id=payload.score_id,
        ended_at=datetime.now(timezone.utc),
        duration_seconds=payload.duration_seconds,
        metrics_json=json.dumps(payload.metrics_json, ensure_ascii=False),
        alignment_events_json=json.dumps(
            [e.model_dump() for e in payload.alignment_events], ensure_ascii=False
        ),
    )
    db.add(session)
    db.commit()
    db.refresh(session)
    return PracticeSessionOut.model_validate(session)


@app.get("/api/sessions", response_model=list[PracticeSessionOut], tags=["sessions"])
def list_my_sessions(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    if current_user.role == "admin":
        rows = (
            db.query(PracticeSession)
            .join(User, User.id == PracticeSession.user_id)
            .filter(User.role != "admin")
            .order_by(PracticeSession.started_at.desc())
            .limit(50)
            .all()
        )
    else:
        rows = (
            db.query(PracticeSession)
            .filter(PracticeSession.user_id == current_user.id)
            .order_by(PracticeSession.started_at.desc())
            .limit(50)
            .all()
        )
    return [PracticeSessionOut.model_validate(r) for r in rows]


@app.get("/api/sessions/summary", response_model=PracticeSummaryOut, tags=["sessions"])
def get_my_sessions_summary(
    tz_offset_minutes: int = Query(default=480, ge=-720, le=840),
    daily_goal_minutes: int = Query(default=15, ge=5, le=180),
    user_id: int | None = Query(default=None, ge=1),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    if current_user.role == "admin":
        non_admin_users = (
            db.query(User)
            .filter(User.role != "admin")
            .order_by(User.created_at.asc())
            .all()
        )
        users_by_id = {u.id: u for u in non_admin_users}
        non_admin_ids = list(users_by_id.keys())

        streak_by_uid: dict[int, UserStreakSetting] = {}
        if non_admin_ids:
            streak_rows = (
                db.query(UserStreakSetting)
                .filter(UserStreakSetting.user_id.in_(non_admin_ids))
                .all()
            )
            streak_by_uid = {sr.user_id: sr for sr in streak_rows}

        all_other_rows: list[dict] = []
        if non_admin_ids:
            raw_rows = (
                db.query(PracticeSession, Score.title, Score.composer)
                .outerjoin(Score, Score.id == PracticeSession.score_id)
                .filter(PracticeSession.user_id.in_(non_admin_ids))
                .order_by(PracticeSession.started_at.desc())
                .limit(1000)
                .all()
            )
            for sess, title, composer in raw_rows:
                owner = users_by_id.get(sess.user_id)
                all_other_rows.append(
                    {
                        "id": sess.id,
                        "score_id": sess.score_id,
                        "score_title": title or f"乐谱 #{sess.score_id}",
                        "composer": composer or "",
                        "started_at": sess.started_at,
                        "ended_at": sess.ended_at,
                        "duration_seconds": sess.duration_seconds,
                        "metrics_json": sess.metrics_json,
                        "user_id": sess.user_id,
                        "username": owner.username if owner else "",
                        "user_display_name": (owner.display_name or owner.username) if owner else "",
                    }
                )

        users_meta = [
            {
                "id": u.id,
                "username": u.username,
                "display_name": u.display_name or u.username,
                "role": u.role,
                "is_active": u.is_active,
                "rest_weekdays": normalize_rest_weekdays(
                    streak_by_uid[u.id].rest_weekdays_json if u.id in streak_by_uid else []
                ),
                "stored_frozen_dates": normalize_frozen_dates(
                    streak_by_uid[u.id].frozen_dates_json if u.id in streak_by_uid else []
                ),
            }
            for u in non_admin_users
        ]
        other_users = compute_users_practice_overview(
            users_meta,
            all_other_rows,
            tz_offset_minutes=tz_offset_minutes,
            daily_goal_minutes=daily_goal_minutes,
        )

        if user_id is not None:
            target = users_by_id.get(user_id)
            if not target:
                raise HTTPException(status_code=404, detail="未找到该普通用户")
            target_rows = [r for r in all_other_rows if r["user_id"] == user_id]
            sr = streak_by_uid.get(user_id)
            summary = compute_practice_summary(
                target_rows,
                tz_offset_minutes=tz_offset_minutes,
                daily_goal_minutes=daily_goal_minutes,
                rest_weekdays=normalize_rest_weekdays(sr.rest_weekdays_json if sr else []),
                stored_frozen_dates=normalize_frozen_dates(sr.frozen_dates_json if sr else []),
            )
            summary["scope_mode"] = "single_user"
            summary["target_user_id"] = target.id
            summary["target_username"] = target.username
            summary["target_display_name"] = target.display_name or target.username
            summary["other_users"] = other_users
            return PracticeSummaryOut.model_validate(summary)

        summary = compute_practice_summary(
            all_other_rows,
            tz_offset_minutes=tz_offset_minutes,
            daily_goal_minutes=daily_goal_minutes,
            rest_weekdays=[],
            stored_frozen_dates=[],
        )
        summary["scope_mode"] = "all_other_users"
        summary["other_users"] = other_users
        return PracticeSummaryOut.model_validate(summary)

    if user_id is not None and user_id != current_user.id:
        raise HTTPException(status_code=403, detail="无权查看其他用户的练琴数据")

    rows = (
        db.query(PracticeSession, Score.title, Score.composer)
        .outerjoin(Score, Score.id == PracticeSession.score_id)
        .filter(PracticeSession.user_id == current_user.id)
        .order_by(PracticeSession.started_at.desc())
        .limit(500)
        .all()
    )
    payload_rows = [
        {
            "id": sess.id,
            "score_id": sess.score_id,
            "score_title": title or f"乐谱 #{sess.score_id}",
            "composer": composer or "",
            "started_at": sess.started_at,
            "ended_at": sess.ended_at,
            "duration_seconds": sess.duration_seconds,
            "metrics_json": sess.metrics_json,
        }
        for sess, title, composer in rows
    ]

    streak_row = (
        db.query(UserStreakSetting)
        .filter(UserStreakSetting.user_id == current_user.id)
        .first()
    )
    rest_weekdays = normalize_rest_weekdays(streak_row.rest_weekdays_json if streak_row else [])
    stored_frozen = normalize_frozen_dates(streak_row.frozen_dates_json if streak_row else [])

    summary = compute_practice_summary(
        payload_rows,
        tz_offset_minutes=tz_offset_minutes,
        daily_goal_minutes=daily_goal_minutes,
        rest_weekdays=rest_weekdays,
        stored_frozen_dates=stored_frozen,
    )
    summary["scope_mode"] = "self"

    computed_frozen = summary.get("streak_protection", {}).get("frozen_dates", [])
    if computed_frozen != stored_frozen:
        if not streak_row:
            streak_row = UserStreakSetting(
                user_id=current_user.id,
                rest_weekdays_json=json.dumps(rest_weekdays),
                frozen_dates_json=json.dumps(computed_frozen),
            )
            db.add(streak_row)
        else:
            streak_row.frozen_dates_json = json.dumps(computed_frozen)
        db.commit()

    return PracticeSummaryOut.model_validate(summary)


@app.put("/api/sessions/streak-settings", tags=["sessions"])
def update_my_streak_settings(
    payload: StreakSettingsUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    if current_user.role == "admin":
        raise HTTPException(status_code=400, detail="管理员账号不统计个人练琴记录，无需设置休息日")

    cleaned = normalize_rest_weekdays(payload.rest_weekdays)
    row = (
        db.query(UserStreakSetting)
        .filter(UserStreakSetting.user_id == current_user.id)
        .first()
    )
    if not row:
        row = UserStreakSetting(
            user_id=current_user.id,
            rest_weekdays_json=json.dumps(cleaned),
            frozen_dates_json="[]",
        )
        db.add(row)
    else:
        row.rest_weekdays_json = json.dumps(cleaned)
    db.commit()
    return {"ok": True, "rest_weekdays": cleaned}


# ---------- Admin Management ----------

@app.get("/api/admin/users", response_model=list[UserOut], tags=["admin"])
def admin_list_users(
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    users = db.query(User).order_by(User.created_at.asc()).all()
    return [UserOut.model_validate(u) for u in users]


@app.patch("/api/admin/users/{user_id}", response_model=UserOut, tags=["admin"])
def admin_update_user(
    user_id: int,
    payload: UserAdminUpdate,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    user = db.query(User).filter(User.id == user_id).first()
    if not user:
        raise HTTPException(status_code=404, detail="用户不存在")
    if user.id == admin.id and payload.is_active is False:
        raise HTTPException(status_code=400, detail="不能禁用当前登录的管理员账号")

    if payload.role is not None:
        user.role = payload.role
    if payload.is_active is not None:
        user.is_active = payload.is_active
    if payload.display_name is not None:
        user.display_name = payload.display_name.strip()
    if payload.reset_password is not None:
        user.password_hash = hash_password(payload.reset_password)

    db.commit()
    db.refresh(user)
    return UserOut.model_validate(user)


@app.get("/api/admin/omr-jobs", response_model=list[OMRJobOut], tags=["admin"])
def admin_list_omr_jobs(
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    jobs = db.query(OMRJob).order_by(OMRJob.created_at.desc()).limit(100).all()
    return [OMRJobOut.model_validate(j) for j in jobs]


@app.get("/api/admin/omr-diagnostics", tags=["admin"])
def admin_get_omr_diagnostics(
    tail: int = Query(default=80, ge=10, le=200),
    _admin: User = Depends(require_admin),
):
    service_url = (settings.omr_service_url or "").strip()
    audiveris_url = (settings.audiveris_service_url or "").strip()
    health = check_omr_service_health(service_url)
    audiveris_health = check_omr_service_health(audiveris_url) if audiveris_url else None
    omr_logs: list[str] = []
    omr_error = ""
    if service_url:
        try:
            payload = fetch_omr_service_logs(service_url, tail=tail)
            omr_logs = list(payload.get("logs") or [])
        except OMREngineError as exc:
            omr_error = str(exc)

    audiveris_logs: list[str] = []
    audiveris_error = ""
    if audiveris_url:
        try:
            aud_payload = fetch_omr_service_logs(audiveris_url, tail=tail)
            audiveris_logs = list(aud_payload.get("logs") or [])
        except OMREngineError as exc:
            audiveris_error = str(exc)

    return {
        "omr_service_url": service_url,
        "audiveris_service_url": audiveris_url,
        "omr_primary_engine": settings.omr_primary_engine,
        "omr_timeout_sec": settings.omr_timeout_sec,
        "pdftoppm_available": has_pdftoppm(),
        "health": health,
        "audiveris_health": audiveris_health,
        "vlm": {
            "enabled": bool(settings.vlm_enabled),
            "configured": is_vlm_configured(
                settings.vlm_enabled,
                settings.vlm_api_url,
                settings.vlm_api_key,
            ),
            "model": settings.vlm_model,
            "api_url": (settings.vlm_api_url or "").strip(),
        },
        "backend_logs": get_backend_omr_logs(tail=tail),
        "omr_service_logs": omr_logs,
        "omr_service_error": omr_error,
        "audiveris_service_logs": audiveris_logs,
        "audiveris_service_error": audiveris_error,
    }


@app.post("/api/admin/omr-models/sync", tags=["admin"])
def admin_sync_omr_models(
    download: bool = Query(default=False),
    _admin: User = Depends(require_admin),
):
    service_url = (settings.omr_service_url or "").strip()
    if not service_url:
        raise HTTPException(status_code=400, detail="未配置 PIANO_OMR_SERVICE_URL")
    try:
        return trigger_omr_models_sync(service_url, download=download)
    except OMREngineError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


# ---------- Backup & Restore ----------

def _sqlite_db_path() -> Path:
    return resolve_sqlite_path(settings.resolved_database_url, settings.data_dir)


def _resolve_backup_zip_path(filename: str) -> tuple[str, Path]:
    try:
        safe_name = validate_backup_filename(filename)
    except BackupError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    backups_root = settings.backups_dir.resolve()
    target = (backups_root / safe_name).resolve()
    if target.parent != backups_root:
        raise HTTPException(status_code=400, detail="非法备份文件路径")
    return safe_name, target


def _prepare_restore_runtime(db: Session) -> None:
    """Stop active OMR workers and release pooled SQLite connections before restoring."""
    try:
        cancel_all_omr_jobs(db)
    except Exception:
        pass
    db.close()
    engine.dispose()


@app.get("/api/account/backup", tags=["account"])
def download_personal_account_backup(
    tz_offset_minutes: int = Query(default=480, ge=-720, le=840),
    daily_goal_minutes: int = Query(default=15, ge=5, le=180),
    current_user: User = Depends(get_current_user),
):
    try:
        payload = build_personal_account_backup(
            _sqlite_db_path(),
            current_user.id,
            tz_offset_minutes=tz_offset_minutes,
            daily_goal_minutes=daily_goal_minutes,
        )
    except BackupError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    slug = re.sub(r"[^A-Za-z0-9._-]+", "_", current_user.username or "").strip("._-") or "user"
    ts = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    dl_name = f"piano-account-{slug}-{ts}.json"
    body = json.dumps(payload, ensure_ascii=False, indent=2)
    body_bytes = body.encode("utf-8")
    return Response(
        content=body_bytes,
        media_type="application/json; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="{dl_name}"',
            "Content-Length": str(len(body_bytes)),
            "Cache-Control": "no-store",
        },
    )


@app.post("/api/account/restore", response_model=PersonalRestoreResponse, tags=["account"])
async def restore_my_account_backup(
    file: UploadFile = File(...),
    current_user: User = Depends(get_current_user),
):
    max_bytes = 20 * 1024 * 1024
    raw = await file.read(max_bytes + 1)
    if len(raw) > max_bytes:
        raise HTTPException(status_code=413, detail="个人备份文件超过 20 MB 上限")
    try:
        payload = json.loads(raw.decode("utf-8"))
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"备份文件不是有效的 UTF-8 JSON：{exc}") from exc

    try:
        result = restore_personal_account_backup(_sqlite_db_path(), current_user.id, payload)
    except BackupError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return PersonalRestoreResponse.model_validate(result)


@app.get("/api/admin/backups", response_model=BackupOverviewOut, tags=["admin"])
def admin_get_backups(_admin: User = Depends(require_admin)):
    overview = get_backup_overview(
        db_path=_sqlite_db_path(),
        pdf_dir=settings.pdf_dir,
        align_dir=settings.align_dir,
        backups_dir=settings.backups_dir,
    )
    return BackupOverviewOut.model_validate(overview)


@app.get("/api/admin/backups/tasks/active", response_model=BackupTaskOut | None, tags=["admin"])
def admin_get_active_backup_task(_admin: User = Depends(require_admin)):
    task = backup_task_manager.get_active_task()
    return BackupTaskOut.model_validate(task) if task else None


@app.get("/api/admin/backups/tasks/{task_id}", response_model=BackupTaskOut, tags=["admin"])
def admin_get_backup_task(task_id: str, _admin: User = Depends(require_admin)):
    task = backup_task_manager.get_task(task_id)
    if not task:
        raise HTTPException(status_code=404, detail="备份任务不存在或已过期")
    return BackupTaskOut.model_validate(task)


@app.post("/api/admin/backups", response_model=BackupTaskOut, tags=["admin"])
def admin_create_backup(
    payload: BackupCreateRequest,
    _admin: User = Depends(require_admin),
):
    resolved_type = payload.backup_type
    if resolved_type is None:
        resolved_type = "full" if (payload.include_pdfs is not False) else "score_omr"
    db_path = _sqlite_db_path()
    pdf_dir = settings.pdf_dir
    align_dir = settings.align_dir
    ext_path = settings.external_sources_path
    backups_dir = settings.backups_dir
    tz_off = payload.tz_offset_minutes

    try:
        task = backup_task_manager.start_task(
            kind="backup",
            backup_type=resolved_type,
            worker_fn=lambda cb: create_full_backup_zip(
                db_path=db_path,
                pdf_dir=pdf_dir,
                align_dir=align_dir,
                external_sources_path=ext_path,
                backups_dir=backups_dir,
                backup_type=resolved_type,
                include_pdfs=(resolved_type == "full"),
                include_align_files=(resolved_type in ("full", "score_omr")),
                tz_offset_minutes=tz_off,
                on_progress=cb,
            ),
        )
    except BackupError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return BackupTaskOut.model_validate(task)


@app.get("/api/admin/backups/{filename}/download", tags=["admin"])
def admin_download_backup(
    filename: str,
    _admin: User = Depends(require_admin),
):
    safe_name, target = _resolve_backup_zip_path(filename)
    if not target.is_file():
        raise HTTPException(status_code=404, detail="备份文件不存在")
    return FileResponse(
        path=target,
        media_type="application/zip",
        filename=safe_name,
        headers={"Cache-Control": "no-store"},
    )


@app.delete("/api/admin/backups/{filename}", tags=["admin"])
def admin_delete_backup(
    filename: str,
    _admin: User = Depends(require_admin),
):
    safe_name, target = _resolve_backup_zip_path(filename)
    if not target.is_file():
        raise HTTPException(status_code=404, detail="备份文件不存在")
    target.unlink(missing_ok=True)
    return {"ok": True, "deleted": safe_name}


@app.post("/api/admin/backups/restore-upload", response_model=BackupTaskOut, tags=["admin"])
async def admin_restore_backup_upload(
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    settings.backups_dir.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix="upload-restore-", suffix=".zip", dir=str(settings.backups_dir))
    tmp_path = Path(tmp_name)
    max_bytes = settings.max_backup_upload_bytes
    total = 0
    try:
        with open(fd, "wb") as dst:
            while True:
                chunk = await file.read(1024 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_bytes:
                    raise HTTPException(
                        status_code=413,
                        detail=f"上传的备份包超过 {max_bytes // (1024 * 1024)} MB 上限；超大备份请放入 NAS data/backups/ 后在列表中恢复",
                    )
                dst.write(chunk)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise

    if backup_task_manager.get_active_task() is not None:
        tmp_path.unlink(missing_ok=True)
        raise HTTPException(status_code=409, detail="已有备份或恢复任务正在进行中，请稍候")

    _prepare_restore_runtime(db)
    db_path = _sqlite_db_path()
    pdf_dir = settings.pdf_dir
    align_dir = settings.align_dir
    ext_path = settings.external_sources_path
    backups_dir = settings.backups_dir

    def _run_upload_restore(cb):
        try:
            return restore_from_backup_zip(
                zip_path=tmp_path,
                db_path=db_path,
                pdf_dir=pdf_dir,
                align_dir=align_dir,
                external_sources_path=ext_path,
                backups_dir=backups_dir,
                create_safety_backup=True,
                on_progress=cb,
            )
        finally:
            tmp_path.unlink(missing_ok=True)

    try:
        task = backup_task_manager.start_task(
            kind="restore",
            backup_type="upload",
            worker_fn=_run_upload_restore,
        )
    except BackupError as exc:
        tmp_path.unlink(missing_ok=True)
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return BackupTaskOut.model_validate(task)


@app.post("/api/admin/backups/{filename}/restore", response_model=BackupTaskOut, tags=["admin"])
def admin_restore_backup(
    filename: str,
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    safe_name, target = _resolve_backup_zip_path(filename)
    if not target.is_file():
        raise HTTPException(status_code=404, detail="备份文件不存在")
    if backup_task_manager.get_active_task() is not None:
        raise HTTPException(status_code=409, detail="已有备份或恢复任务正在进行中，请稍候")

    _prepare_restore_runtime(db)
    db_path = _sqlite_db_path()
    pdf_dir = settings.pdf_dir
    align_dir = settings.align_dir
    ext_path = settings.external_sources_path
    backups_dir = settings.backups_dir

    try:
        task = backup_task_manager.start_task(
            kind="restore",
            backup_type=safe_name,
            worker_fn=lambda cb: restore_from_backup_zip(
                zip_path=target,
                db_path=db_path,
                pdf_dir=pdf_dir,
                align_dir=align_dir,
                external_sources_path=ext_path,
                backups_dir=backups_dir,
                create_safety_backup=True,
                on_progress=cb,
            ),
        )
    except BackupError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return BackupTaskOut.model_validate(task)
