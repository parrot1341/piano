from datetime import datetime, timezone
from sqlalchemy import (
    Boolean,
    Column,
    DateTime,
    ForeignKey,
    Integer,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import relationship

from .database import Base


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


class User(Base):
    __tablename__ = "users"

    id = Column(Integer, primary_key=True, index=True)
    username = Column(String(64), unique=True, index=True, nullable=False)
    display_name = Column(String(100), nullable=False, default="")
    password_hash = Column(String(255), nullable=False)
    role = Column(String(16), nullable=False, default="user")  # "admin" | "user"
    is_active = Column(Boolean, nullable=False, default=True)
    created_at = Column(DateTime(timezone=True), default=utcnow, nullable=False)

    library_items = relationship("UserLibrary", back_populates="user", cascade="all, delete-orphan")
    sessions = relationship("PracticeSession", back_populates="user", cascade="all, delete-orphan")


class Score(Base):
    __tablename__ = "scores"

    id = Column(Integer, primary_key=True, index=True)
    title = Column(String(200), index=True, nullable=False)
    composer = Column(String(160), index=True, nullable=False, default="")
    tags = Column(String(500), nullable=False, default="")  # comma-separated tags
    key_signature = Column(String(32), nullable=False, default="")
    difficulty = Column(String(32), nullable=False, default="")
    page_count = Column(Integer, nullable=False, default=0)

    pdf_filename = Column(String(255), nullable=False)
    align_filename = Column(String(255), nullable=True)  # optional .mid / .musicxml / .json

    # OMR pipeline state: "pending" | "processing" | "ready" | "failed" | "manual_only"
    omr_status = Column(String(32), nullable=False, default="pending")
    omr_message = Column(String(500), nullable=False, default="")

    # "public" (visible to all users to add to personal library) | "private"
    visibility = Column(String(16), nullable=False, default="public")
    uploaded_by = Column(Integer, ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at = Column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)

    library_entries = relationship("UserLibrary", back_populates="score", cascade="all, delete-orphan")
    omr_jobs = relationship("OMRJob", back_populates="score", cascade="all, delete-orphan")


class UserLibrary(Base):
    __tablename__ = "user_library"
    __table_args__ = (UniqueConstraint("user_id", "score_id", name="uq_user_score"),)

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    score_id = Column(Integer, ForeignKey("scores.id", ondelete="CASCADE"), nullable=False, index=True)

    # Personal preferences per score
    preferred_turn_mode = Column(String(24), nullable=False, default="half")  # "single" | "half" | "spread"
    last_page = Column(Integer, nullable=False, default=1)
    notes = Column(Text, nullable=False, default="")
    added_at = Column(DateTime(timezone=True), default=utcnow, nullable=False)

    user = relationship("User", back_populates="library_items")
    score = relationship("Score", back_populates="library_entries")


class OMRJob(Base):
    __tablename__ = "omr_jobs"

    id = Column(Integer, primary_key=True, index=True)
    score_id = Column(Integer, ForeignKey("scores.id", ondelete="CASCADE"), nullable=False, index=True)
    status = Column(String(32), nullable=False, default="pending")  # pending | processing | ready | failed
    progress = Column(Integer, nullable=False, default=0)  # 0..100
    engine = Column(String(64), nullable=False, default="stub-v1")  # future: homr | oemer | audiveris
    error_message = Column(Text, nullable=False, default="")
    created_at = Column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at = Column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)

    score = relationship("Score", back_populates="omr_jobs")


class PracticeSession(Base):
    """Reserved schema for future performance scoring and analytics."""

    __tablename__ = "practice_sessions"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    score_id = Column(Integer, ForeignKey("scores.id", ondelete="CASCADE"), nullable=False, index=True)
    started_at = Column(DateTime(timezone=True), default=utcnow, nullable=False)
    ended_at = Column(DateTime(timezone=True), nullable=True)
    duration_seconds = Column(Integer, nullable=False, default=0)
    # Future JSON payload: rhythm_accuracy, pitch_accuracy, tempo_stability, overall_score
    metrics_json = Column(Text, nullable=False, default="{}")
    alignment_events_json = Column(Text, nullable=False, default="[]")

    user = relationship("User", back_populates="sessions")


class UserScoreSetting(Base):
    """Per-user per-score metronome and tempo preferences (auto-created via create_all)."""

    __tablename__ = "user_score_settings"
    __table_args__ = (UniqueConstraint("user_id", "score_id", name="uq_user_score_setting"),)

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    score_id = Column(Integer, ForeignKey("scores.id", ondelete="CASCADE"), nullable=False, index=True)
    bpm = Column(Integer, nullable=False, default=90)
    time_sig_num = Column(Integer, nullable=False, default=4)
    time_sig_den = Column(Integer, nullable=False, default=4)
    count_in_bars = Column(Integer, nullable=False, default=1)
    metronome_mode = Column(String(24), nullable=False, default="count_in_then_visual")
    updated_at = Column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class UserStreakSetting(Base):
    """Per-user weekly fixed rest days and historical freeze dates (Option C streak protection)."""

    __tablename__ = "user_streak_settings"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), unique=True, nullable=False, index=True)
    rest_weekdays_json = Column(Text, nullable=False, default="[]")
    frozen_dates_json = Column(Text, nullable=False, default="[]")
    updated_at = Column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)
