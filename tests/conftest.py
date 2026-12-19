from __future__ import annotations

import sqlite3
from datetime import date
from pathlib import Path
from typing import Iterator

import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.core.cycle import cycle_key_for_date
from app.db import init_db, open_connection
from app.main import create_app


def assert_ledger_invariants(conn: sqlite3.Connection) -> None:
    """Verify all 7 global ledger invariants against a real SQLite database."""
    # 1. Foreign key integrity
    fk_rows = conn.execute("PRAGMA foreign_key_check").fetchall()
    assert fk_rows == [], f"Foreign key violations found: {[dict(r) for r in fk_rows]}"

    # 2. Line-item balance: SUM(total_cents) == ABS(transactions.amount_cents)
    line_item_mismatches = conn.execute(
        """
        SELECT t.id, ABS(t.amount_cents) AS expected_abs, SUM(li.total_cents) AS items_sum
        FROM transactions t
        JOIN transaction_line_items li ON li.transaction_id = t.id
        GROUP BY t.id
        HAVING SUM(li.total_cents) != ABS(t.amount_cents)
        """
    ).fetchall()
    assert line_item_mismatches == [], (
        f"Line-item sum mismatch: {[dict(r) for r in line_item_mismatches]}"
    )

    # 3. Upload row accounting
    upload_mismatches = conn.execute(
        """
        SELECT id, rows_total, rows_inserted, rows_merged, rows_queued, rows_skipped
        FROM statement_uploads
        WHERE rows_total != (rows_inserted + rows_merged + rows_queued + rows_skipped)
        """
    ).fetchall()
    assert upload_mismatches == [], (
        f"Upload row accounting mismatch: {[dict(r) for r in upload_mismatches]}"
    )

    # 4. No duplicate queue/ledger external IDs for pending queue items
    dup_queue_ledger = conn.execute(
        """
        SELECT q.id, q.account_id, q.external_tx_id
        FROM reconciliation_queue q
        JOIN transactions t
          ON t.account_id = q.account_id AND t.external_tx_id = q.external_tx_id
        WHERE q.status = 'pending'
        """
    ).fetchall()
    assert dup_queue_ledger == [], (
        f"Pending queue items duplicate ledger external_tx_id: {[dict(r) for r in dup_queue_ledger]}"
    )

    # 5. No dangling queue candidates (candidate must be unmatched_local)
    dangling_candidates = conn.execute(
        """
        SELECT q.id, q.candidate_tx_id, t.reconciliation_status
        FROM reconciliation_queue q
        JOIN transactions t ON t.id = q.candidate_tx_id
        WHERE q.status = 'pending'
          AND t.reconciliation_status != 'unmatched_local'
        """
    ).fetchall()
    assert dangling_candidates == [], (
        f"Pending queue candidates not unmatched_local: {[dict(r) for r in dangling_candidates]}"
    )

    # 6. Cycle alignment for unlocked transactions
    tx_rows = conn.execute(
        """
        SELECT id, effective_date, cycle_key
        FROM transactions
        WHERE cycle_key_locked = 0
        """
    ).fetchall()
    for row in tx_rows:
        expected_cycle = cycle_key_for_date(date.fromisoformat(row["effective_date"]))
        assert row["cycle_key"] == expected_cycle, (
            f"Transaction {row['id']} has cycle_key={row['cycle_key']} "
            f"but effective_date={row['effective_date']} expects {expected_cycle}"
        )

    # 7. Refund ceiling: refund amount <= ABS(parent expense amount)
    refund_violations = conn.execute(
        """
        SELECT r.id AS refund_id, r.amount_cents AS refund_cents,
               p.id AS parent_id, p.amount_cents AS parent_cents
        FROM transactions r
        JOIN transactions p ON p.id = r.related_tx_id
        WHERE r.tx_type = 'refund'
          AND r.related_tx_id IS NOT NULL
          AND r.amount_cents > ABS(p.amount_cents)
        """
    ).fetchall()
    assert refund_violations == [], (
        f"Refund exceeds parent amount: {[dict(r) for r in refund_violations]}"
    )


def assert_zbb_invariants(conn: sqlite3.Connection, cycle_key: str) -> None:
    """Verify V1 ledger invariants plus all V2 ZBB accounting & conservation invariants."""
    from app.budget.engine import compute_budget_cycle

    # 1. All V1 ledger invariants must hold
    assert_ledger_invariants(conn)

    # 2. Split integrity: category_id IS NULL, matching sign, exact sum == parent.amount_cents
    split_parents = conn.execute(
        """
        SELECT t.id, t.amount_cents, t.category_id,
               SUM(s.amount_cents) AS splits_sum,
               COUNT(s.id) AS splits_cnt
        FROM transactions t
        JOIN transaction_splits s ON s.transaction_id = t.id
        GROUP BY t.id
        """
    ).fetchall()
    for row in split_parents:
        assert row["category_id"] is None, (
            f"Split transaction {row['id']} must have category_id IS NULL, got {row['category_id']}"
        )
        assert int(row["splits_sum"]) == int(row["amount_cents"]), (
            f"Split sum mismatch on tx {row['id']}: {row['splits_sum']} != {row['amount_cents']}"
        )
        parent_sign = 1 if int(row["amount_cents"]) > 0 else -1
        child_rows = conn.execute(
            "SELECT id, amount_cents FROM transaction_splits WHERE transaction_id = ?",
            (int(row["id"]),),
        ).fetchall()
        for child in child_rows:
            child_sign = 1 if int(child["amount_cents"]) > 0 else -1
            assert child_sign == parent_sign, (
                f"Split {child['id']} on tx {row['id']} has mismatched sign"
            )

    # 3. Opening balance uniqueness per account (non-voided)
    dup_obs = conn.execute(
        """
        SELECT account_id, COUNT(*) AS cnt
        FROM transactions
        WHERE tx_type = 'opening_balance' AND reconciliation_status != 'voided'
        GROUP BY account_id
        HAVING COUNT(*) > 1
        """
    ).fetchall()
    assert dup_obs == [], f"Duplicate opening balances found: {[dict(r) for r in dup_obs]}"

    # 4. Master ZBB Conservation-of-Money Invariant (exact to the cent!)
    budget = compute_budget_cycle(conn, cycle_key)

    liquid_balance_row = conn.execute(
        """
        SELECT COALESCE(SUM(t.amount_cents), 0) AS total_cents
        FROM transactions t
        JOIN accounts a ON a.id = t.account_id
        WHERE a.account_scope = 'on_budget'
          AND a.account_type IN ('chequing', 'savings', 'cash')
          AND t.reconciliation_status != 'voided'
          AND t.cycle_key <= ?
          AND (
              a.cutover_date IS NULL
              OR t.tx_type = 'opening_balance'
              OR t.effective_date > a.cutover_date
          )
        """,
        (cycle_key,),
    ).fetchone()
    liquid_balance = int(liquid_balance_row["total_cents"]) if liquid_balance_row else 0

    uncat_liquid_row = conn.execute(
        """
        SELECT COALESCE(SUM(t.amount_cents), 0) AS total_cents
        FROM transactions t
        JOIN accounts a ON a.id = t.account_id
        WHERE a.account_scope = 'on_budget'
          AND a.account_type IN ('chequing', 'savings', 'cash')
          AND t.reconciliation_status != 'voided'
          AND t.cycle_key <= ?
          AND (
              a.cutover_date IS NULL
              OR t.tx_type = 'opening_balance'
              OR t.effective_date > a.cutover_date
          )
          AND t.tx_type IN ('expense', 'refund')
          AND t.category_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM transaction_splits s WHERE s.transaction_id = t.id)
        """,
        (cycle_key,),
    ).fetchone()
    uncat_liquid = int(uncat_liquid_row["total_cents"]) if uncat_liquid_row else 0

    # Account for any unpaired/in-transit on-budget liquid<->credit transfer difference through cycle_key
    liquid_internal_transfers_row = conn.execute(
        """
        SELECT COALESCE(SUM(t.amount_cents), 0) AS total_cents
        FROM transactions t
        JOIN accounts a ON a.id = t.account_id
        LEFT JOIN transactions rel ON rel.id = t.related_tx_id
        LEFT JOIN accounts rela ON rela.id = rel.account_id
        WHERE a.account_scope = 'on_budget'
          AND a.account_type IN ('chequing', 'savings', 'cash')
          AND t.reconciliation_status != 'voided'
          AND t.cycle_key <= ?
          AND (
              a.cutover_date IS NULL
              OR t.tx_type = 'opening_balance'
              OR t.effective_date > a.cutover_date
          )
          AND t.tx_type = 'transfer'
          AND NOT (
              (COALESCE(rela.account_scope, '') = 'tracking')
              OR (t.related_tx_id IS NULL AND (
                  t.category_id IS NOT NULL
                  OR EXISTS (SELECT 1 FROM transaction_splits s WHERE s.transaction_id = t.id)
              ))
          )
        """,
        (cycle_key,),
    ).fetchone()
    liquid_internal_transfers = (
        int(liquid_internal_transfers_row["total_cents"]) if liquid_internal_transfers_row else 0
    )

    credit_internal_transfers_row = conn.execute(
        """
        SELECT COALESCE(SUM(t.amount_cents), 0) AS total_cents
        FROM transactions t
        JOIN accounts a ON a.id = t.account_id
        LEFT JOIN transactions rel ON rel.id = t.related_tx_id
        LEFT JOIN accounts rela ON rela.id = rel.account_id
        WHERE a.account_scope = 'on_budget'
          AND a.account_type = 'credit'
          AND t.reconciliation_status != 'voided'
          AND t.cycle_key <= ?
          AND (
              a.cutover_date IS NULL
              OR t.tx_type = 'opening_balance'
              OR t.effective_date > a.cutover_date
          )
          AND t.tx_type = 'transfer'
          AND NOT (
              (COALESCE(rela.account_scope, '') = 'tracking')
              OR (t.related_tx_id IS NULL AND (
                  t.category_id IS NOT NULL
                  OR EXISTS (SELECT 1 FROM transaction_splits s WHERE s.transaction_id = t.id)
              ))
          )
        """,
        (cycle_key,),
    ).fetchone()
    credit_internal_transfers = (
        int(credit_internal_transfers_row["total_cents"]) if credit_internal_transfers_row else 0
    )
    in_transit_transfer_delta = liquid_internal_transfers + credit_internal_transfers

    envelopes_plus_uncovered = sum(
        e.available_cents + e.uncovered_credit_overspent_cents for e in budget.envelopes
    )
    card_reserves_total = sum(cr.reserve_available_cents for cr in budget.card_reserves)

    rhs = (
        budget.ready_to_assign_cents
        + budget.next_cycle_holding_cents
        + envelopes_plus_uncovered
        + card_reserves_total
        + uncat_liquid
        + in_transit_transfer_delta
    )
    assert liquid_balance == rhs, (
        f"ZBB Conservation Violation in {cycle_key}: "
        f"LiquidBalance={liquid_balance} != RHS={rhs} (diff={liquid_balance - rhs}) | "
        f"RTA={budget.ready_to_assign_cents}, Holding={budget.next_cycle_holding_cents}, "
        f"Env+Uncov={envelopes_plus_uncovered}, Reserves={card_reserves_total}, "
        f"UncatLiquid={uncat_liquid}, InTransit={in_transit_transfer_delta}"
    )


@pytest.fixture
def db_path(tmp_path: Path) -> Path:
    return tmp_path / "ledger.db"


@pytest.fixture
def data_dir(tmp_path: Path) -> Path:
    d = tmp_path / "data"
    d.mkdir(parents=True, exist_ok=True)
    return d


@pytest.fixture
def db_conn(db_path: Path) -> Iterator[sqlite3.Connection]:
    init_db(db_path)
    conn = open_connection(db_path)
    try:
        yield conn
    finally:
        conn.close()


@pytest.fixture
def settings(db_path: Path, data_dir: Path) -> Settings:
    return Settings(
        db_path=db_path,
        data_dir=data_dir,
        vision_api_base_url="http://fake-vision.local/v1",
        vision_api_key="test-key",
        vision_model="test-vision-model",
    )


@pytest.fixture
def client(settings: Settings) -> Iterator[TestClient]:
    app = create_app(settings=settings)
    with TestClient(app) as tc:
        yield tc
