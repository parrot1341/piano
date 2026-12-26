from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker, declarative_base

from .config import settings

# Ensure storage directories exist before SQLite connects
settings.data_dir.mkdir(parents=True, exist_ok=True)
settings.pdf_dir.mkdir(parents=True, exist_ok=True)
settings.align_dir.mkdir(parents=True, exist_ok=True)

db_url = settings.resolved_database_url
connect_args = {"check_same_thread": False} if db_url.startswith("sqlite") else {}

engine = create_engine(db_url, connect_args=connect_args, future=True)
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine, future=True)
Base = declarative_base()


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
