from __future__ import annotations

import sqlite3

from fastapi import APIRouter, Depends, File, Request, Response, UploadFile, status
from fastapi.responses import FileResponse

from app.db import get_db
from app.schemas import StatementUploadSummary, TransactionResponse
from app.statements import service

router = APIRouter(tags=["statements"])


@router.post(
    "/accounts/{account_id}/statements",
    response_model=StatementUploadSummary,
    status_code=status.HTTP_201_CREATED,
)
async def post_statement(
    account_id: int,
    request: Request,
    file: UploadFile = File(...),
    conn: sqlite3.Connection = Depends(get_db),
) -> StatementUploadSummary:
    content = await file.read()
    filename = file.filename or "statement.csv"
    return service.upload_statement(
        conn=conn,
        settings=request.app.state.settings,
        account_id=account_id,
        filename=filename,
        content=content,
    )


@router.get("/statements", response_model=list[StatementUploadSummary])
def get_statements(
    conn: sqlite3.Connection = Depends(get_db),
) -> list[StatementUploadSummary]:
    return service.list_statements(conn)


@router.get(
    "/statements/{upload_id}/transactions",
    response_model=list[TransactionResponse],
)
def get_statement_transactions(
    upload_id: int,
    conn: sqlite3.Connection = Depends(get_db),
) -> list[TransactionResponse]:
    return service.list_statement_transactions(conn, upload_id)


@router.get("/statements/{upload_id}/download")
def download_statement_file(
    upload_id: int,
    request: Request,
    conn: sqlite3.Connection = Depends(get_db),
) -> FileResponse:
    path, safe_name, media_type = service.get_statement_download(
        conn=conn,
        settings=request.app.state.settings,
        upload_id=upload_id,
    )
    return FileResponse(path=path, filename=safe_name, media_type=media_type)


@router.get("/statements/{upload_id}/export.csv")
def export_statement_csv(
    upload_id: int,
    conn: sqlite3.Connection = Depends(get_db),
) -> Response:
    csv_text, safe_name = service.export_statement_transactions_csv(conn, upload_id)
    return Response(
        content=csv_text,
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{safe_name}"'},
    )


@router.delete("/statements/{upload_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_statement(
    upload_id: int,
    request: Request,
    conn: sqlite3.Connection = Depends(get_db),
) -> Response:
    service.rollback_statement(
        conn=conn,
        settings=request.app.state.settings,
        upload_id=upload_id,
    )
    return Response(status_code=status.HTTP_204_NO_CONTENT)
