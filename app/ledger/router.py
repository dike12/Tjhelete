from __future__ import annotations

import sqlite3

from fastapi import APIRouter, Depends, Query, Response, status

from app.budget.schemas import (
    OpeningBalanceCreate,
    ReceiptLineItemSplitRequest,
    TransactionSplitsPut,
)
from app.db import get_db
from app.ledger import service
from app.schemas import (
    AccountCreate,
    AccountPatch,
    AccountResponse,
    CycleLedgerResponse,
    ManualTransactionCreate,
    ManualTransactionCreateResponse,
    ReconStatus,
    TransactionPatch,
    TransactionResponse,
    TxType,
)

router = APIRouter(tags=["ledger"])


@router.get("/accounts", response_model=list[AccountResponse])
def get_accounts(conn: sqlite3.Connection = Depends(get_db)) -> list[AccountResponse]:
    return service.list_accounts(conn)


@router.post(
    "/accounts",
    response_model=AccountResponse,
    status_code=status.HTTP_201_CREATED,
)
def post_account(
    payload: AccountCreate,
    conn: sqlite3.Connection = Depends(get_db),
) -> AccountResponse:
    return service.create_account(conn, payload)


@router.patch("/accounts/{account_id}", response_model=AccountResponse)
def patch_account(
    account_id: int,
    payload: AccountPatch,
    conn: sqlite3.Connection = Depends(get_db),
) -> AccountResponse:
    return service.patch_account(conn, account_id, payload)


@router.post(
    "/accounts/{account_id}/opening-balance",
    response_model=TransactionResponse,
    status_code=status.HTTP_201_CREATED,
)
def post_opening_balance(
    account_id: int,
    payload: OpeningBalanceCreate,
    conn: sqlite3.Connection = Depends(get_db),
) -> TransactionResponse:
    return service.create_opening_balance(conn, account_id, payload)


@router.get("/transactions", response_model=CycleLedgerResponse)
def get_transactions(
    cycle: str | None = Query(default=None),
    account_id: int | None = Query(default=None),
    recon_status: ReconStatus | None = Query(default=None, alias="status"),
    tx_type: TxType | None = Query(default=None),
    search: str | None = Query(default=None),
    conn: sqlite3.Connection = Depends(get_db),
) -> CycleLedgerResponse:
    return service.get_cycle_ledger(
        conn,
        cycle=cycle,
        account_id=account_id,
        recon_status=recon_status,
        tx_type=tx_type,
        search=search,
    )


@router.post("/transactions", response_model=ManualTransactionCreateResponse)
def post_transaction(
    payload: ManualTransactionCreate,
    response: Response,
    conn: sqlite3.Connection = Depends(get_db),
) -> ManualTransactionCreateResponse:
    result = service.create_manual_transaction(conn, payload)
    response.status_code = (
        status.HTTP_201_CREATED if result.created else status.HTTP_200_OK
    )
    return result


@router.get("/transactions/{tx_id}", response_model=TransactionResponse)
def get_transaction(
    tx_id: int,
    conn: sqlite3.Connection = Depends(get_db),
) -> TransactionResponse:
    return service.get_transaction_by_id(conn, tx_id)


@router.patch("/transactions/{tx_id}", response_model=TransactionResponse)
def patch_transaction(
    tx_id: int,
    payload: TransactionPatch,
    conn: sqlite3.Connection = Depends(get_db),
) -> TransactionResponse:
    return service.patch_transaction(conn, tx_id, payload)


@router.put("/transactions/{tx_id}/splits", response_model=TransactionResponse)
def put_transaction_splits(
    tx_id: int,
    payload: TransactionSplitsPut,
    conn: sqlite3.Connection = Depends(get_db),
) -> TransactionResponse:
    return service.put_transaction_splits(conn, tx_id, payload)


@router.delete("/transactions/{tx_id}/splits", response_model=TransactionResponse)
def delete_transaction_splits(
    tx_id: int,
    conn: sqlite3.Connection = Depends(get_db),
) -> TransactionResponse:
    return service.delete_transaction_splits(conn, tx_id)


@router.post("/transactions/{tx_id}/splits/from-receipt", response_model=TransactionResponse)
def post_transaction_splits_from_receipt(
    tx_id: int,
    payload: ReceiptLineItemSplitRequest,
    conn: sqlite3.Connection = Depends(get_db),
) -> TransactionResponse:
    return service.split_transaction_from_receipt(conn, tx_id, payload)
