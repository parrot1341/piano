import json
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
from fastapi.responses import FileResponse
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
from .config import settings
from .database import Base, SessionLocal, engine, get_db
from .models import OMRJob, PracticeSession, Score, User, UserLibrary
from .omr_worker import run_omr_pipeline
from .schemas import (
    AlignAnchorsUpdate,
    AlignmentPackOut,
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
