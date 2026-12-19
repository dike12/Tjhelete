from __future__ import annotations

import sqlite3

from fastapi import HTTPException, status

from app.budget.engine import _record_event, _upsert_category_allocation, compute_budget_cycle
from app.budget.schemas import BudgetCycleResponse, SweepRequest
from app.core.cycle import cycle_bounds
from app.db import immediate_transaction


def sweep_cycle_leftovers(
    conn: sqlite3.Connection,
    cycle_key: str,
    payload: SweepRequest,
) -> BudgetCycleResponse:
    """Atomically sweep positive leftovers from sweep-policy categories to destination or RTA."""
    try:
        cycle_bounds(cycle_key)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc

    dest_cat = None
    if payload.destination_category_id is not None:
        dest_cat = conn.execute(
            "SELECT id, name FROM categories WHERE id = ?",
            (payload.destination_category_id,),
        ).fetchone()
        if dest_cat is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Destination category {payload.destination_category_id} not found",
            )

    with immediate_transaction(conn):
        snapshot = compute_budget_cycle(conn, cycle_key)
        allowed_ids = set(payload.category_ids) if payload.category_ids is not None else None

        total_swept = 0
        for env in snapshot.envelopes:
            if env.category_id == payload.destination_category_id:
                continue
            if env.available_cents <= 0:
                continue
            if allowed_ids is not None:
                if env.category_id not in allowed_ids:
                    continue
            elif env.rollover_policy != "sweep":
                continue

            sweep_amt = env.available_cents
            _upsert_category_allocation(
                conn,
                cycle_key,
                env.category_id,
                env.assigned_cents - sweep_amt,
            )
            total_swept += sweep_amt
            dest_label = str(dest_cat["name"]) if dest_cat is not None else "Ready to Assign"
            _record_event(
                conn,
                cycle_key=cycle_key,
                event_type="closeout_sweep",
                from_category_id=env.category_id,
                to_category_id=payload.destination_category_id,
                amount_cents=sweep_amt,
                detail=f"Swept {sweep_amt} cents from {env.name} to {dest_label}",
            )

        if total_swept > 0 and payload.destination_category_id is not None:
            dest_row = conn.execute(
                "SELECT assigned_cents FROM cycle_allocations WHERE cycle_key = ? AND category_id = ?",
                (cycle_key, payload.destination_category_id),
            ).fetchone()
            dest_prev = int(dest_row["assigned_cents"]) if dest_row is not None else 0
            _upsert_category_allocation(
                conn,
                cycle_key,
                payload.destination_category_id,
                dest_prev + total_swept,
            )

        conn.execute(
            """
            INSERT INTO cycle_closeouts (cycle_key, closed_at)
            VALUES (?, datetime('now'))
            ON CONFLICT(cycle_key) DO UPDATE SET closed_at = datetime('now')
            """,
            (cycle_key,),
        )

    return compute_budget_cycle(conn, cycle_key)
