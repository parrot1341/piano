from datetime import datetime
from typing import Literal
from pydantic import BaseModel, Field


RoleType = Literal["admin", "user"]
VisibilityType = Literal["public", "private"]
TurnModeType = Literal["single", "half", "spread"]


class TokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    user: "UserOut"


class LoginRequest(BaseModel):
    username: str = Field(..., min_length=2, max_length=64)
    password: str = Field(..., min_length=4, max_length=128)


class RegisterRequest(BaseModel):
    username: str = Field(..., min_length=2, max_length=64)
    password: str = Field(..., min_length=6, max_length=128)
    display_name: str = Field(default="", max_length=100)


class UserOut(BaseModel):
    id: int
    username: str
    display_name: str
    role: str
    is_active: bool
    created_at: datetime

    model_config = {"from_attributes": True}


OmrEngineChoice = Literal["auto", "homr", "audiveris"]


class ChangePasswordRequest(BaseModel):
    current_password: str = Field(..., min_length=1, max_length=128)
    new_password: str = Field(..., min_length=6, max_length=128)


class UserAdminUpdate(BaseModel):
    role: RoleType | None = None
    is_active: bool | None = None
    display_name: str | None = None
    reset_password: str | None = Field(default=None, min_length=6, max_length=128)


class ScoreOut(BaseModel):
    id: int
    title: str
    composer: str
    tags: list[str]
    key_signature: str
    difficulty: str
    page_count: int
    has_alignment_track: bool
    omr_status: str
    omr_message: str
    visibility: str
    uploaded_by: int | None
    created_at: datetime
    updated_at: datetime

    # Hydrated for current authenticated user
    in_my_library: bool = False
    preferred_turn_mode: TurnModeType = "half"
    last_page: int = 1
    pdf_url: str
    align_pack_url: str | None = None


class PageAnchorSchema(BaseModel):
    page: int
    start_frame: int
    end_frame: int
    start_measure: int
    end_measure: int


class AlignmentNoteEventSchema(BaseModel):
    frame: int = Field(..., ge=0)
    beat: float = Field(..., ge=0.0)
    measure: int = Field(..., ge=1)
    pitches: list[int] = Field(default_factory=list)


class AlignmentPackOut(BaseModel):
    version: int
    score_id: int
    source_type: str
    hop_ms: int
    total_frames: int
    total_duration_sec: float
    total_measures: int
    page_count: int
    page_anchors: list[PageAnchorSchema]
    chroma_frames: list[list[float]]
    frame_measures: list[int]
    frame_beats: list[float]
    frame_onsets: list[float]
    events: list[AlignmentNoteEventSchema] | None = None


class AlignAnchorsUpdate(BaseModel):
    page_start_measures: list[int] = Field(..., min_length=1)


class SystemBoxSchema(BaseModel):
    system_index: int = Field(..., ge=0)
    top: float = Field(..., ge=0.0, le=1.0)
    bottom: float = Field(..., ge=0.0, le=1.0)
    left: float = Field(default=0.06, ge=0.0, le=1.0)
    right: float = Field(default=0.94, ge=0.0, le=1.0)
    start_measure: int | None = Field(default=None, ge=1)
    end_measure: int | None = Field(default=None, ge=1)
    barlines: list[float] | None = None


class PageLayoutSchema(BaseModel):
    page: int = Field(..., ge=1)
    source: Literal["detected", "manual", "fallback"] = "detected"
    systems: list[SystemBoxSchema] = Field(default_factory=list)


class ScoreLayoutUpdate(BaseModel):
    layout_version: int = Field(default=1, ge=1)
    page_count: int = Field(..., ge=1)
    pages: list[PageLayoutSchema] = Field(default_factory=list)


class ScoreLayoutOut(ScoreLayoutUpdate):
    score_id: int


class ScoreUpdate(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=200)
    composer: str | None = Field(default=None, max_length=160)
    tags: list[str] | None = None
    key_signature: str | None = Field(default=None, max_length=32)
    difficulty: str | None = Field(default=None, max_length=32)
    visibility: VisibilityType | None = None


class LibraryPreferenceUpdate(BaseModel):
    preferred_turn_mode: TurnModeType | None = None
    last_page: int | None = Field(default=None, ge=1)
    notes: str | None = None


class OMRJobOut(BaseModel):
    id: int
    score_id: int
    status: str
    progress: int
    engine: str
    error_message: str
    created_at: datetime
    updated_at: datetime

    model_config = {"from_attributes": True}


class AlignmentEventIn(BaseModel):
    ts_ms: int
    measure_index: int
    beat_offset: float = 0.0
    confidence: float = Field(default=0.0, ge=0.0, le=1.0)
    detected_chroma: list[float] | None = None


class PracticeSessionCreate(BaseModel):
    score_id: int
    duration_seconds: int = Field(default=0, ge=0)
    alignment_events: list[AlignmentEventIn] = Field(default_factory=list)
    metrics_json: dict = Field(default_factory=dict)


class PracticeSessionOut(BaseModel):
    id: int
    score_id: int
    user_id: int
    started_at: datetime
    ended_at: datetime | None
    duration_seconds: int
    metrics_json: str

    model_config = {"from_attributes": True}


ExternalSourceType = Literal["mutopia", "url"]
ExternalAlignKind = Literal["midi", "midi_zip", "musicxml", "json", "none"]


class ExternalSearchItem(BaseModel):
    source: ExternalSourceType = "mutopia"
    external_id: str
    title: str
    composer: str = ""
    opus: str = ""
    instrument: str = ""
    style: str = ""
    pdf_url: str
    align_url: str | None = None
    align_kind: ExternalAlignKind = "none"
    info_url: str = ""
    already_imported_score_id: int | None = None


class ExternalSearchResponse(BaseModel):
    source: ExternalSourceType = "mutopia"
    query: str
    items: list[ExternalSearchItem] = Field(default_factory=list)


class ExternalImportRequest(BaseModel):
    source: ExternalSourceType
    external_id: str | None = None
    pdf_url: str | None = None
    align_url: str | None = None
    title: str | None = Field(default=None, max_length=200)
    composer: str | None = Field(default=None, max_length=160)
    tags: str | list[str] | None = None
    key_signature: str = Field(default="", max_length=32)
    difficulty: str = Field(default="", max_length=32)
    visibility: VisibilityType = "public"
    add_to_library: bool = True
    force_duplicate: bool = False


class ExternalImportResponse(BaseModel):
    score: ScoreOut
    deduplicated: bool = False
    align_status: Literal["ready", "none", "failed"] = "none"
    message: str = ""


class BookInboxFileOut(BaseModel):
    filename: str
    size_bytes: int
    modified_at: str


class BookPieceCandidateOut(BaseModel):
    id: str
    title: str
    composer: str = ""
    key_signature: str = ""
    start_page: int = Field(..., ge=1)
    end_page: int = Field(..., ge=1)
    include: bool = True
    is_front_matter: bool = False
    confidence: float = Field(default=0.5, ge=0.0, le=1.0)
    reason: str = ""


class BookAnalyzeInboxRequest(BaseModel):
    filename: str = Field(..., min_length=1, max_length=260)


class BookAnalyzeResponse(BaseModel):
    session_id: str
    source_type: Literal["inbox", "upload"]
    source_name: str
    page_count: int
    detected_method: Literal["pdf_outline", "text_layout_heuristic", "manual_fallback"]
    pieces: list[BookPieceCandidateOut] = Field(default_factory=list)


class BookCommitPieceIn(BaseModel):
    title: str = Field(..., min_length=1, max_length=200)
    composer: str = Field(default="", max_length=160)
    key_signature: str = Field(default="", max_length=32)
    tags: str | list[str] | None = None
    start_page: int = Field(..., ge=1)
    end_page: int = Field(..., ge=1)


class BookCommitRequest(BaseModel):
    pieces: list[BookCommitPieceIn] = Field(..., min_length=1)
    book_tag: str = Field(default="", max_length=80)
    default_composer: str = Field(default="", max_length=160)
    visibility: VisibilityType = "public"
    add_to_library: bool = True


class BookCommitResponse(BaseModel):
    created_count: int
    scores: list[ScoreOut] = Field(default_factory=list)
    message: str = ""


class BatchSubdirOut(BaseModel):
    name: str
    rel_path: str
    pdf_count: int
    align_count: int
    total_bytes: int
    modified_at: str


class BatchDirectoryInfoOut(BaseModel):
    display_path: str
    total_pdf_count: int
    total_align_count: int
    root_pdf_count: int
    root_align_count: int
    subdirs: list[BatchSubdirOut] = Field(default_factory=list)
    zip_files: list[BookInboxFileOut] = Field(default_factory=list)


class BatchAnalyzeDirectoryRequest(BaseModel):
    subdir: str = ""
    zip_filename: str | None = None


class BatchCandidateItemOut(BaseModel):
    item_id: str
    rel_path: str
    title: str
    detected_pdf_title: str = ""
    title_source: Literal["filename", "pdf_text", "pdf_meta"]
    composer: str = ""
    key_signature: str = ""
    difficulty: str = ""
    tags: list[str] = Field(default_factory=list)
    page_count: int
    pdf_size_bytes: int
    paired_align_name: str | None = None
    duplicate_score_id: int | None = None
    duplicate_reason: str = ""
    include: bool = True
    recognition_note: str = ""


class BatchAnalyzeResponse(BaseModel):
    session_id: str
    source_type: Literal["files", "zip", "directory", "directory_zip"]
    source_label: str
    suggested_batch_tag: str = ""
    items: list[BatchCandidateItemOut] = Field(default_factory=list)
    skipped_files: list[str] = Field(default_factory=list)
    total_pdf_count: int
    paired_align_count: int
    duplicate_count: int


class BatchCommitItemIn(BaseModel):
    item_id: str = Field(..., min_length=1, max_length=32)
    title: str = Field(..., min_length=1, max_length=200)
    composer: str = Field(default="", max_length=160)
    key_signature: str = Field(default="", max_length=32)
    difficulty: str = Field(default="", max_length=32)
    tags: str | list[str] | None = None


class BatchCommitRequest(BaseModel):
    items: list[BatchCommitItemIn] = Field(..., min_length=1)
    batch_tag: str = Field(default="", max_length=80)
    default_composer: str = Field(default="", max_length=160)
    visibility: VisibilityType = "public"
    add_to_library: bool = True


class BatchCommitFailedItemOut(BaseModel):
    item_id: str
    title: str
    error: str


class BatchCommitResponse(BaseModel):
    created_count: int
    align_ready_count: int
    failed_items: list[BatchCommitFailedItemOut] = Field(default_factory=list)
    scores: list[ScoreOut] = Field(default_factory=list)
    message: str = ""


class BatchScoreIdsRequest(BaseModel):
    score_ids: list[int] = Field(..., min_length=1, max_length=300)


class BatchOmrRetryRequest(BatchScoreIdsRequest):
    engine: OmrEngineChoice = "auto"


class ScanUnscannedOmrRequest(BaseModel):
    engine: OmrEngineChoice = "auto"
    scope: Literal["all", "mine", "public"] = "all"
    include_failed: bool = True


class BatchLibraryActionRequest(BaseModel):
    score_ids: list[int] = Field(..., min_length=1, max_length=300)
    action: Literal["add", "remove"] = "add"


class BatchScoreSkippedOut(BaseModel):
    score_id: int
    reason: str


class BatchScoreActionResponse(BaseModel):
    succeeded_ids: list[int] = Field(default_factory=list)
    skipped: list[BatchScoreSkippedOut] = Field(default_factory=list)
    message: str = ""


class ScoreCountsOut(BaseModel):
    mine: int = Field(default=0, ge=0)
    public: int = Field(default=0, ge=0)


class PracticeTopScoreOut(BaseModel):
    score_id: int
    title: str
    composer: str = ""
    session_count: int = 0
    total_duration_seconds: int = 0
    last_practiced_at: str = ""


class PracticeRecentSessionOut(BaseModel):
    id: int
    score_id: int
    score_title: str
    composer: str = ""
    started_at: str = ""
    ended_at: str | None = None
    duration_seconds: int = 0
    xp: int = 0
    metrics: dict = Field(default_factory=dict)
    user_id: int | None = None
    username: str = ""
    user_display_name: str = ""


class PracticeUserOverviewOut(BaseModel):
    user_id: int
    username: str
    display_name: str = ""
    is_active: bool = True
    total_sessions: int = 0
    total_duration_seconds: int = 0
    today_duration_seconds: int = 0
    today_sessions: int = 0
    last_7_days_duration_seconds: int = 0
    last_7_days_sessions: int = 0
    streak_days: int = 0
    practiced_today: bool = False
    streak_status: Literal["active_today", "rest_today", "at_risk", "broken"] = "broken"
    level: int = 1
    level_title: str = "启蒙琴童"
    total_xp: int = 0
    last_practiced_at: str = ""


class PracticeDayBucketOut(BaseModel):
    date: str
    weekday_label: str
    duration_seconds: int = 0
    sessions: int = 0
    xp: int = 0
    active: bool = False
    goal_met: bool = False
    is_today: bool = False
    day_status: str = "missed"


class PracticeHeatmapDayOut(BaseModel):
    date: str
    weekday_label: str
    duration_seconds: int = 0
    sessions: int = 0
    level: int = 0
    is_today: bool = False
    day_status: str = "missed"


class StreakProtectionOut(BaseModel):
    rest_weekdays: list[int] = Field(default_factory=list)
    max_rest_weekdays: int = 2
    freeze_cards_available: int = 0
    freeze_cards_max: int = 2
    freeze_cards_used_total: int = 0
    xp_per_freeze_card: int = 300
    xp_to_next_freeze_card: int = 300
    today_is_rest_day: bool = False
    frozen_dates: list[str] = Field(default_factory=list)


class StreakSettingsUpdate(BaseModel):
    rest_weekdays: list[int] = Field(default_factory=list)


MetronomeModeType = Literal["audio_visual", "visual_only", "count_in_then_visual"]


class MetronomeSettingOut(BaseModel):
    bpm: int = Field(default=90, ge=30, le=240)
    time_sig_num: Literal[2, 3, 4, 6] = 4
    time_sig_den: Literal[4, 8] = 4
    count_in_bars: Literal[0, 1, 2] = 1
    metronome_mode: MetronomeModeType = "count_in_then_visual"


class MetronomeSettingUpdate(BaseModel):
    bpm: int = Field(default=90, ge=30, le=240)
    time_sig_num: Literal[2, 3, 4, 6] = 4
    time_sig_den: Literal[4, 8] = 4
    count_in_bars: Literal[0, 1, 2] = 1
    metronome_mode: MetronomeModeType = "count_in_then_visual"


class PracticeXpOut(BaseModel):
    total_xp: int = 0
    today_xp: int = 0
    last_7_days_xp: int = 0
    level: int = 1
    level_title: str = "启蒙琴童"
    current_level_xp: int = 0
    next_level_xp: int | None = None
    progress_pct: int = 0


class PracticeAchievementOut(BaseModel):
    key: str
    title: str
    description: str
    icon: str
    unlocked: bool = False
    current: int = 0
    target: int = 1
    progress_pct: int = 0


class PracticeSummaryOut(BaseModel):
    scope_mode: Literal["self", "all_other_users", "single_user"] = "self"
    target_user_id: int | None = None
    target_username: str = ""
    target_display_name: str = ""
    other_users: list[PracticeUserOverviewOut] = Field(default_factory=list)
    total_sessions: int = 0
    total_duration_seconds: int = 0
    unique_scores_count: int = 0
    last_7_days_duration_seconds: int = 0
    last_7_days_sessions: int = 0
    streak_days: int = 0
    practiced_today: bool = False
    streak_status: Literal["active_today", "rest_today", "at_risk", "broken"] = "broken"
    longest_streak_days: int = 0
    total_practice_days: int = 0
    daily_goal_minutes: int = 15
    daily_goal_seconds: int = 900
    today_duration_seconds: int = 0
    today_sessions: int = 0
    today_goal_pct: int = 0
    today_goal_met: bool = False
    streak_protection: StreakProtectionOut = Field(default_factory=StreakProtectionOut)
    xp: PracticeXpOut = Field(default_factory=PracticeXpOut)
    last_7_days: list[PracticeDayBucketOut] = Field(default_factory=list)
    heatmap_28d: list[PracticeHeatmapDayOut] = Field(default_factory=list)
    achievements: list[PracticeAchievementOut] = Field(default_factory=list)
    top_scores: list[PracticeTopScoreOut] = Field(default_factory=list)
    recent_sessions: list[PracticeRecentSessionOut] = Field(default_factory=list)


BackupTypeLiteral = Literal["full", "user_data", "score_omr"]


class BackupCreateRequest(BaseModel):
    backup_type: BackupTypeLiteral | None = None
    include_pdfs: bool | None = None
    tz_offset_minutes: int = Field(default=480, ge=-720, le=840)


class BackupLiveStatsOut(BaseModel):
    users: int = 0
    scores: int = 0
    user_library: int = 0
    omr_jobs: int = 0
    practice_sessions: int = 0
    user_score_settings: int = 0
    user_streak_settings: int = 0
    pdf_files: int = 0
    pdf_bytes: int = 0
    musicxml_files: int = 0
    midi_and_other_align_files: int = 0
    align_packs: int = 0
    layouts: int = 0
    align_bytes: int = 0


class BackupFileItemOut(BaseModel):
    filename: str
    size_bytes: int = 0
    created_at: str = ""
    backup_type: str = "unknown"
    include_pdfs: bool = True
    valid: bool = True
    counts: dict = Field(default_factory=dict)


class BackupOverviewOut(BaseModel):
    live_stats: BackupLiveStatsOut = Field(default_factory=BackupLiveStatsOut)
    backups: list[BackupFileItemOut] = Field(default_factory=list)
    backups_dir_display: str = "/data/backups"


class BackupRestoreResponse(BaseModel):
    ok: bool = True
    backup_type: str = "full"
    safety_backup_filename: str | None = None
    restored_users: int = 0
    restored_scores: int = 0
    restored_user_library: int = 0
    restored_omr_jobs: int = 0
    restored_practice_sessions: int = 0
    restored_user_score_settings: int = 0
    restored_user_streak_settings: int = 0
    skipped_unmatched_scores: int = 0
    restored_pdf_files: int = 0
    restored_align_files: int = 0
    restored_external_sources: bool = False
    message: str = ""


class BackupTaskOut(BaseModel):
    task_id: str
    kind: Literal["backup", "restore"]
    backup_type: str
    status: Literal["running", "done", "failed"]
    stage: str = ""
    current: int = 0
    total: int = 0
    percent: int = 0
    message: str = ""
    started_at: str = ""
    finished_at: str | None = None
    result: dict | None = None
    error: str | None = None


class PersonalRestoreResponse(BaseModel):
    ok: bool = True
    library_added: int = 0
    library_updated: int = 0
    library_skipped_missing_score: int = 0
    sessions_added: int = 0
    sessions_skipped_duplicate: int = 0
    sessions_skipped_missing_score: int = 0
    daily_goal_minutes: int | None = None
    message: str = ""


TokenResponse.model_rebuild()
