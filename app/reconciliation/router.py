from __future__ import annotations

import sqlite3

from fastapi import APIRouter, Depends, status

from app.db import get_db
from app.reconciliation import queue as queue_service
from app.schemas import QueueItemResponse, QueueMergeRequest, TransactionResponse

router = APIRouter(tags=["reconciliation"])


@router.get("/reconciliation/queue", response_model=list[QueueItemResponse])
def get_reconciliation_queue(
    conn: sqlite3.Connection = Depends(get_db),
) -> list[QueueItemResponse]:
    return queue_service.list_pending_queue(conn)


@router.post(
    "/reconciliation/queue/{queue_id}/merge",
    response_model=TransactionResponse,
    status_code=status.HTTP_200_OK,
)
def post_queue_merge(
    queue_id: int,
    payload: QueueMergeRequest,
    conn: sqlite3.Connection = Depends(get_db),
) -> TransactionResponse:
    return queue_service.merge_queue_item(conn, queue_id, payload.target_transaction_id)


@router.post(
    "/reconciliation/queue/{queue_id}/insert",
    response_model=TransactionResponse,
    status_code=status.HTTP_201_CREATED,
)
def post_queue_insert(
    queue_id: int,
    conn: sqlite3.Connection = Depends(get_db),
) -> TransactionResponse:
    return queue_service.insert_queue_item_separate(conn, queue_id)
