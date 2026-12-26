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


settings = Settings()
