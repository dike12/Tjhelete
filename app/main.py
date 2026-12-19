from __future__ import annotations

import logging
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import AsyncIterator

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles

from app.budget.router import router as budget_router
from app.config import Settings, load_settings
from app.db import init_db
from app.ledger.router import router as ledger_router
from app.ledger.service import set_reverse_candidate_finder
from app.logging_config import configure_logging
from app.receipts.extractor import ReceiptExtractor, build_default_extractor
from app.receipts.router import router as receipts_router
from app.reconciliation.matcher import find_reverse_bank_candidates
from app.reconciliation.queue import (
    reconcile_statement_row,
    reevaluate_pending_queue_after_rollback,
)
from app.reconciliation.router import router as reconciliation_router
from app.statements.router import router as statements_router
from app.statements.service import set_post_rollback_hook, set_row_ingestion_handler

logger = logging.getLogger("tjhelete.api")

DEFAULT_FRONTEND_DIST = Path(__file__).resolve().parent.parent / "frontend" / "dist"


def create_app(
    settings: Settings | None = None,
    receipt_extractor: ReceiptExtractor | None = None,
    frontend_dist_dir: Path | None = None,
) -> FastAPI:
    resolved_settings = settings or load_settings()
    configure_logging(resolved_settings.log_level)

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        resolved_settings.data_dir.mkdir(parents=True, exist_ok=True)
        resolved_settings.receipts_dir.mkdir(parents=True, exist_ok=True)
        resolved_settings.statements_dir.mkdir(parents=True, exist_ok=True)
        init_db(resolved_settings.db_path)
        extractor_obj = app.state.receipt_extractor
        extractor_name = type(extractor_obj).__name__
        endpoint = getattr(extractor_obj, "endpoint", resolved_settings.vision_api_base_url)
        key_configured = bool(
            (resolved_settings.vision_api_key and not resolved_settings.vision_api_key.startswith("replace-"))
            or (
                resolved_settings.cloudflare_api_token
                and not resolved_settings.cloudflare_api_token.startswith("replace-")
            )
        )
        logger.info(
            "Tjhelete started: db=%s data_dir=%s extractor=%s model=%s endpoint=%s api_key_configured=%s",
            resolved_settings.db_path,
            resolved_settings.data_dir,
            extractor_name,
            resolved_settings.vision_model,
            endpoint,
            key_configured,
        )
        yield

    app = FastAPI(
        title="Tjhelete — Personal Transaction Ledger & Reconciliation Engine",
        version="1.0.0",
        lifespan=lifespan,
    )

    @app.middleware("http")
    async def request_logging_middleware(request: Request, call_next):  # type: ignore[no-untyped-def]
        req_id = uuid.uuid4().hex[:8]
        request.state.request_id = req_id
        t0 = time.monotonic()
        try:
            response = await call_next(request)
        except Exception as exc:
            elapsed_ms = int((time.monotonic() - t0) * 1000)
            logger.exception(
                "Unhandled exception [req=%s] %s %s (%dms): %s: %s",
                req_id,
                request.method,
                request.url.path,
                elapsed_ms,
                type(exc).__name__,
                exc,
            )
            return JSONResponse(
                status_code=500,
                content={
                    "detail": (
                        f"Internal server error (ref: {req_id}): "
                        f"{type(exc).__name__}: {exc}"
                    )
                },
                headers={"X-Request-Id": req_id},
            )

        elapsed_ms = int((time.monotonic() - t0) * 1000)
        response.headers["X-Request-Id"] = req_id
        if request.url.path.startswith("/api"):
            log_fn = logger.warning if response.status_code >= 400 else logger.info
            log_fn(
                "[req=%s] %s %s -> %d (%dms)",
                req_id,
                request.method,
                request.url.path,
                response.status_code,
                elapsed_ms,
            )
        return response
    set_reverse_candidate_finder(find_reverse_bank_candidates)
    set_row_ingestion_handler(reconcile_statement_row)
    set_post_rollback_hook(reevaluate_pending_queue_after_rollback)

    app.state.settings = resolved_settings
    app.state.receipt_extractor = receipt_extractor or build_default_extractor(resolved_settings)
    app.include_router(ledger_router, prefix="/api")
    app.include_router(statements_router, prefix="/api")
    app.include_router(reconciliation_router, prefix="/api")
    app.include_router(receipts_router, prefix="/api")
    app.include_router(budget_router, prefix="/api")

    dist_dir = frontend_dist_dir if frontend_dist_dir is not None else DEFAULT_FRONTEND_DIST
    index_html = dist_dir / "index.html"
    if index_html.is_file():
        assets_dir = dist_dir / "assets"
        if assets_dir.is_dir():
            app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="frontend-assets")

        @app.post("/share-target", include_in_schema=False)
        def share_target_fallback() -> RedirectResponse:
            """Graceful redirect if a Web Share Target POST arrives before the service worker is active."""
            return RedirectResponse(url="/capture", status_code=303)

        @app.get("/{full_path:path}", include_in_schema=False)
        def serve_spa(full_path: str) -> FileResponse:
            if full_path == "api" or full_path.startswith("api/"):
                raise HTTPException(status_code=404, detail="Not Found")
            candidate = (dist_dir / full_path).resolve()
            try:
                candidate.relative_to(dist_dir.resolve())
            except ValueError as exc:
                raise HTTPException(status_code=404, detail="Not Found") from exc
            if full_path and candidate.is_file():
                if full_path == "sw.js":
                    return FileResponse(
                        candidate,
                        media_type="application/javascript",
                        headers={
                            "Cache-Control": "no-cache, no-store, must-revalidate",
                            "Service-Worker-Allowed": "/",
                        },
                    )
                if full_path == "manifest.webmanifest":
                    return FileResponse(
                        candidate,
                        media_type="application/manifest+json",
                        headers={"Cache-Control": "no-cache"},
                    )
                return FileResponse(candidate)
            return FileResponse(index_html, headers={"Cache-Control": "no-cache"})

    return app


app = create_app()
