import json
import re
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

from .align_builder import build_alignment_pack, reanchor_alignment_pack
from .auth import (
    create_access_token,
    get_current_user,
    get_current_user_optional,
    hash_password,
    require_admin,
    verify_password,
)
from .book_splitter import (
    analyze_pdf_book,
    extract_single_page_pdf_bytes,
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
from .models import OMRJob, PracticeSession, Score, User, UserLibrary
from .omr_worker import run_omr_pipeline
from .schemas import (
    AlignAnchorsUpdate,
    AlignmentPackOut,
    BookAnalyzeInboxRequest,
    BookAnalyzeResponse,
    BookCommitRequest,
    BookCommitResponse,
    BookInboxFileOut,
    BookPieceCandidateOut,
    ExternalImportRequest,
    ExternalImportResponse,
    ExternalSearchItem,
    ExternalSearchResponse,
    LibraryPreferenceUpdate,
    LoginRequest,
    OMRJobOut,
    PracticeSessionCreate,
    PracticeSessionOut,
    RegisterRequest,
    ScoreLayoutOut,
    ScoreLayoutUpdate,
    ScoreOut,
    ScoreUpdate,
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
    Base.metadata.create_all(bind=engine)
    _bootstrap_admin()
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
    current_user: User = Depends(get_current_user),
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

    background_tasks.add_task(run_omr_pipeline, job.id)

    return _serialize_score(score, lib_entry)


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


@app.delete("/api/scores/{score_id}", tags=["scores"])
def delete_score(
    score_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    score = db.query(Score).filter(Score.id == score_id).first()
    if not score:
        raise HTTPException(status_code=404, detail="乐谱不存在")
    if not _can_edit_score(score, current_user):
        raise HTTPException(status_code=403, detail="无权删除该乐谱")

    (settings.pdf_dir / score.pdf_filename).unlink(missing_ok=True)
    if score.align_filename:
        (settings.align_dir / score.align_filename).unlink(missing_ok=True)
    _align_pack_path(score.id).unlink(missing_ok=True)
    _layout_path(score.id).unlink(missing_ok=True)

    db.delete(score)
    db.commit()
    remove_by_score_id(score_id)
    return {"ok": True}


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
    current_user: User = Depends(get_current_user),
):
    score = db.query(Score).filter(Score.id == score_id).first()
    if not score:
        raise HTTPException(status_code=404, detail="乐谱不存在")
    if not _can_edit_score(score, current_user):
        raise HTTPException(status_code=403, detail="无权更新该乐谱对齐轨")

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
    current_user: User = Depends(get_current_user),
):
    score = db.query(Score).filter(Score.id == score_id).first()
    if not score:
        raise HTTPException(status_code=404, detail="乐谱不存在")
    if not _can_edit_score(score, current_user):
        raise HTTPException(status_code=403, detail="无权校准该乐谱页码锚点")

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
        layout_version=2,
        page_count=max(1, score.page_count or 1),
        pages=[],
    )


@app.put("/api/scores/{score_id}/layout", response_model=ScoreLayoutOut, tags=["scores"])
def update_score_layout(
    score_id: int,
    payload: ScoreLayoutUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    score = db.query(Score).filter(Score.id == score_id).first()
    if not score:
        raise HTTPException(status_code=404, detail="乐谱不存在")
    if not _can_edit_score(score, current_user):
        raise HTTPException(status_code=403, detail="无权保存该乐谱布局")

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
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    score = db.query(Score).filter(Score.id == score_id).first()
    if not score:
        raise HTTPException(status_code=404, detail="乐谱不存在")
    if not _can_edit_score(score, current_user):
        raise HTTPException(status_code=403, detail="无权重试识别")

    score.omr_status = "pending"
    score.omr_message = "已重新加入识别队列"
    job = OMRJob(score_id=score.id, status="pending", progress=0, engine="stub-v1")
    db.add(job)
    db.commit()
    db.refresh(job)

    background_tasks.add_task(run_omr_pipeline, job.id)
    return OMRJobOut.model_validate(job)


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
    current_user: User = Depends(get_current_user),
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
    current_user: User = Depends(get_current_user),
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
    _current_user: User = Depends(get_current_user),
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
    current_user: User = Depends(get_current_user),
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
    current_user: User = Depends(get_current_user),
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
    current_user: User = Depends(get_current_user),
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
    current_user: User = Depends(get_current_user),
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
    current_user: User = Depends(get_current_user),
):
    session = _load_book_session(session_id, current_user)
    _delete_book_session(session_id, session)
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
    rows = (
        db.query(PracticeSession)
        .filter(PracticeSession.user_id == current_user.id)
        .order_by(PracticeSession.started_at.desc())
        .limit(50)
        .all()
    )
    return [PracticeSessionOut.model_validate(r) for r in rows]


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
