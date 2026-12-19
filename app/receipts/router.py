from __future__ import annotations

import sqlite3

from fastapi import APIRouter, Depends, File, Query, Request, UploadFile, status
from fastapi.responses import FileResponse

from app.db import get_db
from app.receipts import service
from app.schemas import (
    ReceiptConfirmRequest,
    ReceiptExtractResponse,
    ReceiptListItem,
    TransactionResponse,
)

router = APIRouter(tags=["receipts"])


@router.get("/receipts", response_model=list[ReceiptListItem])
def get_receipts(
    cycle: str | None = Query(default=None, pattern=r"^\d{4}-\d{2}$"),
    account_id: int | None = None,
    search: str | None = None,
    conn: sqlite3.Connection = Depends(get_db),
) -> list[ReceiptListItem]:
    return service.list_receipts(
        conn,
        cycle=cycle,
        account_id=account_id,
        search=search,
    )


@router.post(
    "/receipts/extract",
    response_model=ReceiptExtractResponse,
    status_code=status.HTTP_200_OK,
)
async def post_receipt_extract(
    request: Request,
    file: UploadFile = File(...),
    conn: sqlite3.Connection = Depends(get_db),
) -> ReceiptExtractResponse:
    content = await file.read()
    return service.extract_receipt(
        conn=conn,
        settings=request.app.state.settings,
        extractor=request.app.state.receipt_extractor,
        filename=file.filename,
        content=content,
        content_type=file.content_type,
    )


@router.post(
    "/receipts/confirm",
    response_model=TransactionResponse,
    status_code=status.HTTP_201_CREATED,
)
def post_receipt_confirm(
    payload: ReceiptConfirmRequest,
    conn: sqlite3.Connection = Depends(get_db),
) -> TransactionResponse:
    return service.confirm_receipt(conn, payload)


@router.get("/receipts/{receipt_id}/image")
def get_receipt_image(
    receipt_id: int,
    download: bool = False,
    conn: sqlite3.Connection = Depends(get_db),
) -> FileResponse:
    path, media_type = service.get_receipt_image_path(conn, receipt_id)
    disposition = "attachment" if download else "inline"
    return FileResponse(
        path=path,
        media_type=media_type,
        headers={"Content-Disposition": f'{disposition}; filename="{path.name}"'},
    )
