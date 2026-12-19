from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv

MAX_UPLOAD_BYTES = 15 * 1024 * 1024  # 15 MB


@dataclass(frozen=True)
class Settings:
    db_path: Path
    data_dir: Path
    vision_api_base_url: str
    vision_api_key: str
    vision_model: str
    cloudflare_account_id: str = ""
    cloudflare_api_token: str = ""
    log_level: str = "INFO"
    max_upload_bytes: int = MAX_UPLOAD_BYTES

    @property
    def receipts_dir(self) -> Path:
        return self.data_dir / "receipts"

    @property
    def statements_dir(self) -> Path:
        return self.data_dir / "statements"


def load_settings() -> Settings:
    load_dotenv()
    data_dir = Path(os.getenv("DATA_DIR", "./data")).resolve()
    db_path = Path(os.getenv("DB_PATH", str(data_dir / "ledger.db"))).resolve()
    cf_account_id = os.getenv("CLOUDFLARE_ACCOUNT_ID", "").strip()
    cf_api_token = os.getenv("CLOUDFLARE_API_TOKEN", "").strip()
    openrouter_key = os.getenv("OPENROUTER_API_KEY", "").strip()

    default_base_url = (
        f"https://api.cloudflare.com/client/v4/accounts/{cf_account_id}/ai/run"
        if cf_account_id and not openrouter_key
        else "https://openrouter.ai/api/alpha/extractions"
    )
    default_model = (
        "@cf/cloudflare/clairic"
        if cf_account_id and not openrouter_key
        else "cloudflare/clairic"
    )
    return Settings(
        db_path=db_path,
        data_dir=data_dir,
        vision_api_base_url=os.getenv("VISION_API_BASE_URL", default_base_url),
        vision_api_key=os.getenv("VISION_API_KEY", openrouter_key or cf_api_token),
        vision_model=os.getenv("VISION_MODEL", default_model),
        cloudflare_account_id=cf_account_id,
        cloudflare_api_token=cf_api_token,
        log_level=os.getenv("LOG_LEVEL", "INFO").strip().upper(),
    )
