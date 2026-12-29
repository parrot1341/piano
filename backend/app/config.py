from pathlib import Path
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    app_name: str = "Piano Studio API"
    secret_key: str = "change-me-in-production-use-env-secret-key"
    algorithm: str = "HS256"
    access_token_expire_minutes: int = 60 * 24 * 30  # 30 days for home NAS convenience

    data_dir: Path = Path("/data")
    database_url: str | None = None

    # Default admin account created automatically if DB has no users
    bootstrap_admin_username: str = "admin"
    bootstrap_admin_password: str = "piano123"

    # Optional external download settings (also falls back to HTTP_PROXY / HTTPS_PROXY env vars)
    http_proxy: str | None = None
    https_proxy: str | None = None
    external_timeout_sec: int = 25
    max_pdf_bytes: int = 50 * 1024 * 1024
    max_align_bytes: int = 10 * 1024 * 1024
    max_book_pdf_bytes: int = 300 * 1024 * 1024
    max_batch_upload_bytes: int = 300 * 1024 * 1024
    max_batch_uncompressed_bytes: int = 500 * 1024 * 1024
    max_batch_files: int = 300
    max_backup_upload_bytes: int = 300 * 1024 * 1024

    # Optional external OMR microservice (e.g. http://omr:8090 with --profile omr)
    omr_service_url: str | None = None
    omr_timeout_sec: int = 600
    # Optional second OMR engine: Audiveris (e.g. http://audiveris:8091 with --profile audiveris)
    audiveris_service_url: str | None = None
    # Dual-engine routing mode: "auto" (primary then fallback/compare), "homr", or "audiveris"
    omr_primary_engine: str = "auto"

    # Optional OpenAI-compatible multimodal VLM fallback for degraded rows/measures
    vlm_enabled: bool = False
    vlm_api_url: str | None = None
    vlm_api_key: str | None = None
    vlm_model: str = "gpt-4o-mini"
    vlm_timeout_sec: int = 60

    model_config = SettingsConfigDict(env_prefix="PIANO_", env_file=".env", extra="ignore")

    @property
    def resolved_database_url(self) -> str:
        if self.database_url:
            return self.database_url
        db_path = self.data_dir / "piano.db"
        return f"sqlite:///{db_path}"

    @property
    def pdf_dir(self) -> Path:
        return self.data_dir / "uploads" / "pdf"

    @property
    def align_dir(self) -> Path:
        return self.data_dir / "uploads" / "align"

    @property
    def external_sources_path(self) -> Path:
        return self.data_dir / "external_sources.json"

    @property
    def inbox_dir(self) -> Path:
        return self.data_dir / "inbox"

    @property
    def book_sessions_dir(self) -> Path:
        return self.data_dir / "book_sessions"

    @property
    def batch_import_dir(self) -> Path:
        return self.data_dir / "batch_import"

    @property
    def batch_sessions_dir(self) -> Path:
        return self.data_dir / "batch_sessions"

    @property
    def omr_work_dir(self) -> Path:
        return self.data_dir / "omr_work"

    @property
    def backups_dir(self) -> Path:
        return self.data_dir / "backups"


settings = Settings()
