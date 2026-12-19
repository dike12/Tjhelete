from __future__ import annotations

import sqlite3
from collections import defaultdict

from fastapi import HTTPException, status

from app.budget.engine import _record_event, _upsert_category_allocation, compute_budget_cycle
from app.budget.schemas import (
    AnnualPlanResponse,
    AnnualPlanRow,
    BudgetCycleResponse,
    PerformanceSummary,
    PlanCellUpdateRequest,
)
from app.core.cycle import current_cycle_key, cycle_bounds, parse_cycle_key
from app.db import immediate_transaction


def get_annual_plan(conn: sqlite3.Connection, year: int) -> AnnualPlanResponse:
    """Compute the 12-cycle Annual Plan with 1-cycle lagged income bridge, live actuals, and deltas."""
    if year < 1970 or year > 2999:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=f"Invalid plan year: {year}",
        )

    cycle_keys = [f"{year:04d}-{m:02d}" for m in range(1, 13)]
    prior_dec = f"{year - 1:04d}-12"
    all_keys = [prior_dec, *cycle_keys]
    placeholders = ",".join("?" for _ in all_keys)
    year_placeholders = ",".join("?" for _ in cycle_keys)

    # 1. Active income streams
    stream_rows = conn.execute(
        """
        SELECT id, name
        FROM income_streams
        WHERE archived = 0
        ORDER BY sort_order ASC, id ASC
        """
    ).fetchall()

    # 2. Active categories grouped by plan_section ('expenses' | 'savings')
    cat_rows = conn.execute(
        """
        SELECT c.id, c.group_id, c.name, g.plan_section
        FROM categories c
        JOIN category_groups g ON g.id = c.group_id
        WHERE c.archived = 0 AND g.archived = 0
        ORDER BY g.sort_order ASC, g.id ASC, c.sort_order ASC, c.id ASC
        """
    ).fetchall()

    # 3. Planned income cells (including prior_dec for January's lagged bridge)
    inc_plan_map: dict[tuple[str, int], int] = defaultdict(int)
    prior_dec_plan_count = 0
    prior_dec_plan_sum = 0
    for row in conn.execute(
        f"""
        SELECT ip.cycle_key, ip.income_stream_id, ip.planned_cents
        FROM income_plans ip
        JOIN income_streams s ON s.id = ip.income_stream_id
        WHERE s.archived = 0 AND ip.cycle_key IN ({placeholders})
        """,
        tuple(all_keys),
    ).fetchall():
        ck = str(row["cycle_key"])
        sid = int(row["income_stream_id"])
        amt = int(row["planned_cents"])
        inc_plan_map[(ck, sid)] = amt
        if ck == prior_dec:
            prior_dec_plan_count += 1
            prior_dec_plan_sum += amt

    # 4. Planned category cells
    cat_plan_map: dict[tuple[str, int], int] = defaultdict(int)
    for row in conn.execute(
        f"""
        SELECT cp.cycle_key, cp.category_id, cp.planned_cents
        FROM cycle_plans cp
        JOIN categories c ON c.id = cp.category_id
        WHERE c.archived = 0 AND cp.cycle_key IN ({year_placeholders})
        """,
        tuple(cycle_keys),
    ).fetchall():
        cat_plan_map[(str(row["cycle_key"]), int(row["category_id"]))] = int(row["planned_cents"])

    # 5. Live actuals from SQLite transactions, splits, and cycle_allocations
    tx_rows = conn.execute(
        f"""
        SELECT
            t.id,
            t.amount_cents,
            t.tx_type,
            t.category_id,
            t.cycle_key,
            t.merchant_raw,
            t.merchant_normalized,
            t.related_tx_id,
            a.account_type,
            rela.account_scope AS related_account_scope
        FROM transactions t
        JOIN accounts a ON a.id = t.account_id
        LEFT JOIN transactions rel ON rel.id = t.related_tx_id
        LEFT JOIN accounts rela ON rela.id = rel.account_id
        WHERE a.account_scope = 'on_budget'
          AND t.reconciliation_status != 'voided'
          AND t.cycle_key IN ({placeholders})
        """,
        tuple(all_keys),
    ).fetchall()

    splits_by_tx: dict[int, list[tuple[int, int]]] = defaultdict(list)
    for sr in conn.execute(
        f"""
        SELECT s.transaction_id, s.category_id, s.amount_cents
        FROM transaction_splits s
        JOIN transactions t ON t.id = s.transaction_id
        WHERE t.reconciliation_status != 'voided'
          AND t.cycle_key IN ({year_placeholders})
        """,
        tuple(cycle_keys),
    ).fetchall():
        splits_by_tx[int(sr["transaction_id"])].append(
            (int(sr["category_id"]), int(sr["amount_cents"]))
        )

    cat_assigned_map: dict[tuple[str, int], int] = defaultdict(int)
    cycles_with_data: set[str] = set()
    for ar in conn.execute(
        f"""
        SELECT cycle_key, category_id, assigned_cents
        FROM cycle_allocations
        WHERE cycle_key IN ({year_placeholders})
        """,
        tuple(cycle_keys),
    ).fetchall():
        ck = str(ar["cycle_key"])
        amt = int(ar["assigned_cents"])
        cat_assigned_map[(ck, int(ar["category_id"]))] = amt
        if amt != 0:
            cycles_with_data.add(ck)

    actual_income_by_cycle: dict[str, int] = defaultdict(int)
    actual_income_txs_by_cycle: dict[str, list[tuple[str, int]]] = defaultdict(list)
    cat_activity_by_cycle: dict[tuple[str, int], int] = defaultdict(int)

    for tx in tx_rows:
        ck = str(tx["cycle_key"])
        tx_type = str(tx["tx_type"])
        acc_type = str(tx["account_type"])
        amt = int(tx["amount_cents"])
        tx_id = int(tx["id"])
        is_liquid = acc_type in ("chequing", "savings", "cash")

        if tx_type == "opening_balance":
            continue

        if ck in cycle_keys:
            cycles_with_data.add(ck)

        if tx_type == "income":
            if is_liquid:
                actual_income_by_cycle[ck] += amt
                merchant_text = f"{tx['merchant_raw']} {tx['merchant_normalized']}".lower()
                actual_income_txs_by_cycle[ck].append((merchant_text, amt))
            continue

        if ck == prior_dec:
            continue

        tx_splits = splits_by_tx.get(tx_id, [])
        is_tracking_transfer = tx_type == "transfer" and (
            tx["related_account_scope"] == "tracking"
            or (tx["related_tx_id"] is None and (tx["category_id"] is not None or bool(tx_splits)))
        )
        if tx_type == "transfer" and not is_tracking_transfer:
            continue

        if tx_splits:
            for split_cat_id, split_amt in tx_splits:
                cat_activity_by_cycle[(ck, split_cat_id)] += split_amt
        elif tx["category_id"] is not None:
            cat_activity_by_cycle[(ck, int(tx["category_id"]))] += amt

    # Determine which months have live actuals
    cur_ck = current_cycle_key()
    has_actual = [(ck <= cur_ck) or (ck in cycles_with_data) for ck in cycle_keys]

    # Attribute actual income across active income streams cleanly (exact sum preserved)
    stream_actual_map: dict[tuple[str, int], int] = defaultdict(int)
    if stream_rows:
        first_sid = int(stream_rows[0]["id"])
        stream_matchers = [(int(s["id"]), str(s["name"]).strip().lower()) for s in stream_rows]
        for idx, ck in enumerate(cycle_keys):
            if not has_actual[idx]:
                continue
            if len(stream_rows) == 1:
                stream_actual_map[(ck, first_sid)] = actual_income_by_cycle[ck]
            else:
                for merchant_text, amt in actual_income_txs_by_cycle[ck]:
                    matched_sid = first_sid
                    for sid, sname in stream_matchers:
                        if sname and sname in merchant_text:
                            matched_sid = sid
                            break
                    stream_actual_map[(ck, matched_sid)] += amt

    # Build Income rows
    income_rows: list[AnnualPlanRow] = []
    for s in stream_rows:
        sid = int(s["id"])
        plan_arr = [inc_plan_map.get((ck, sid), 0) for ck in cycle_keys]
        act_arr: list[int | None] = [
            stream_actual_map.get((ck, sid), 0) if has_actual[i] else None
            for i, ck in enumerate(cycle_keys)
        ]
        delta_arr: list[int | None] = [
            (act_arr[i] - plan_arr[i]) if act_arr[i] is not None else None
            for i in range(12)
        ]
        income_rows.append(
            AnnualPlanRow(
                row_id=sid,
                name=str(s["name"]),
                section="income",
                group_id=None,
                plan_by_month=plan_arr,
                actual_by_month=act_arr,
                delta_by_month=delta_arr,
            )
        )

    # Build Expense and Savings rows
    expense_rows: list[AnnualPlanRow] = []
    savings_rows: list[AnnualPlanRow] = []
    for c in cat_rows:
        cid = int(c["id"])
        gid = int(c["group_id"])
        section = str(c["plan_section"])
        plan_arr = [cat_plan_map.get((ck, cid), 0) for ck in cycle_keys]
        act_arr = []
        for i, ck in enumerate(cycle_keys):
            if not has_actual[i]:
                act_arr.append(None)
            elif section == "expenses":
                # Signed expense activity is negative; negate so actual spend is positive like plan
                act_arr.append(-cat_activity_by_cycle.get((ck, cid), 0))
            else:
                # Savings actual tracks funded allocations in cycle_allocations
                act_arr.append(cat_assigned_map.get((ck, cid), 0))
        delta_arr = [
            (act_arr[i] - plan_arr[i]) if act_arr[i] is not None else None
            for i in range(12)
        ]
        row_obj = AnnualPlanRow(
            row_id=cid,
            name=str(c["name"]),
            section="expenses" if section == "expenses" else "savings",
            group_id=gid,
            plan_by_month=plan_arr,
            actual_by_month=act_arr,
            delta_by_month=delta_arr,
        )
        if section == "expenses":
            expense_rows.append(row_obj)
        else:
            savings_rows.append(row_obj)

    # Column totals & 1-cycle lagged Available-to-Plan bridge
    total_income_plan = [sum(r.plan_by_month[m] for r in income_rows) for m in range(12)]
    total_income_actual: list[int | None] = [
        actual_income_by_cycle[cycle_keys[m]] if has_actual[m] else None for m in range(12)
    ]

    jan_available_plan = (
        prior_dec_plan_sum if prior_dec_plan_count > 0 else actual_income_by_cycle[prior_dec]
    )
    available_to_plan = [jan_available_plan] + [total_income_plan[m - 1] for m in range(1, 12)]
    available_actual: list[int | None] = [
        (
            actual_income_by_cycle[prior_dec]
            if m == 0
            else actual_income_by_cycle[cycle_keys[m - 1]]
        )
        if has_actual[m]
        else None
        for m in range(12)
    ]

    total_expenses_plan = [sum(r.plan_by_month[m] for r in expense_rows) for m in range(12)]
    total_expenses_actual: list[int | None] = [
        sum(r.actual_by_month[m] or 0 for r in expense_rows) if has_actual[m] else None
        for m in range(12)
    ]

    total_savings_plan = [sum(r.plan_by_month[m] for r in savings_rows) for m in range(12)]
    total_savings_actual: list[int | None] = [
        sum(r.actual_by_month[m] or 0 for r in savings_rows) if has_actual[m] else None
        for m in range(12)
    ]

    unallocated_plan = [
        available_to_plan[m] - total_expenses_plan[m] - total_savings_plan[m]
        for m in range(12)
    ]
    unallocated_actual: list[int | None] = [
        (
            (available_actual[m] or 0)
            - (total_expenses_actual[m] or 0)
            - (total_savings_actual[m] or 0)
        )
        if has_actual[m]
        else None
        for m in range(12)
    ]

    # YTD Performance Summary across months with actuals
    active_indices = [m for m in range(12) if has_actual[m]]
    performance_summary = PerformanceSummary(
        completed_months=len(active_indices),
        income_actual_cents=sum(total_income_actual[m] or 0 for m in active_indices),
        income_plan_cents=sum(total_income_plan[m] for m in active_indices),
        expenses_actual_cents=sum(total_expenses_actual[m] or 0 for m in active_indices),
        expenses_plan_cents=sum(total_expenses_plan[m] for m in active_indices),
        savings_actual_cents=sum(total_savings_actual[m] or 0 for m in active_indices),
        savings_plan_cents=sum(total_savings_plan[m] for m in active_indices),
    )

    return AnnualPlanResponse(
        year=year,
        cycle_keys=cycle_keys,
        performance_summary=performance_summary,
        income_rows=income_rows,
        expense_rows=expense_rows,
        savings_rows=savings_rows,
        total_income_plan=total_income_plan,
        total_income_actual=total_income_actual,
        available_to_plan=available_to_plan,
        available_actual=available_actual,
        total_expenses_plan=total_expenses_plan,
        total_expenses_actual=total_expenses_actual,
        total_savings_plan=total_savings_plan,
        total_savings_actual=total_savings_actual,
        unallocated_plan=unallocated_plan,
        unallocated_actual=unallocated_actual,
    )


def update_plan_cell(
    conn: sqlite3.Connection,
    payload: PlanCellUpdateRequest,
) -> AnnualPlanResponse:
    """Atomically update a single Annual Plan cell or fill forward through fill_forward_through_month."""
    try:
        year, start_month = parse_cycle_key(payload.cycle_key)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc

    end_month = payload.fill_forward_through_month if payload.fill_forward_through_month is not None else start_month
    if end_month < start_month:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=f"fill_forward_through_month ({end_month}) must be >= start month ({start_month})",
        )

    if payload.section == "income":
        exists = conn.execute(
            "SELECT id FROM income_streams WHERE id = ?",
            (payload.row_id,),
        ).fetchone()
        if exists is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Income stream {payload.row_id} not found",
            )
    else:
        exists = conn.execute(
            "SELECT id FROM categories WHERE id = ?",
            (payload.row_id,),
        ).fetchone()
        if exists is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Category {payload.row_id} not found",
            )

    target_cycles = [f"{year:04d}-{m:02d}" for m in range(start_month, end_month + 1)]
    with immediate_transaction(conn):
        if payload.section == "income":
            for ck in target_cycles:
                conn.execute(
                    """
                    INSERT INTO income_plans (cycle_key, income_stream_id, planned_cents, updated_at)
                    VALUES (?, ?, ?, datetime('now'))
                    ON CONFLICT(cycle_key, income_stream_id)
                    DO UPDATE SET planned_cents = excluded.planned_cents, updated_at = datetime('now')
                    """,
                    (ck, payload.row_id, payload.planned_cents),
                )
        else:
            for ck in target_cycles:
                conn.execute(
                    """
                    INSERT INTO cycle_plans (cycle_key, category_id, planned_cents, updated_at)
                    VALUES (?, ?, ?, datetime('now'))
                    ON CONFLICT(cycle_key, category_id)
                    DO UPDATE SET planned_cents = excluded.planned_cents, updated_at = datetime('now')
                    """,
                    (ck, payload.row_id, payload.planned_cents),
                )

    return get_annual_plan(conn, year)


def fund_cycle_from_plan(
    conn: sqlite3.Connection,
    cycle_key: str,
) -> BudgetCycleResponse:
    """Atomically copy cycle_plans for cycle_key into cycle_allocations and log fund_from_plan."""
    try:
        cycle_bounds(cycle_key)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc

    with immediate_transaction(conn):
        plan_rows = conn.execute(
            """
            SELECT cp.category_id, cp.planned_cents
            FROM cycle_plans cp
            JOIN categories c ON c.id = cp.category_id
            WHERE cp.cycle_key = ? AND c.archived = 0
            """,
            (cycle_key,),
        ).fetchall()
        plan_map = {int(r["category_id"]): int(r["planned_cents"]) for r in plan_rows}

        existing_alloc_ids = {
            int(r["category_id"])
            for r in conn.execute(
                "SELECT category_id FROM cycle_allocations WHERE cycle_key = ?",
                (cycle_key,),
            ).fetchall()
        }

        all_active_cat_ids = [
            int(r["id"])
            for r in conn.execute("SELECT id FROM categories WHERE archived = 0").fetchall()
        ]

        total_funded = 0
        funded_count = 0
        for cid in all_active_cat_ids:
            target = plan_map.get(cid, 0)
            if target != 0 or cid in existing_alloc_ids or cid in plan_map:
                _upsert_category_allocation(conn, cycle_key, cid, target)
                total_funded += target
                if target != 0:
                    funded_count += 1

        _record_event(
            conn,
            cycle_key=cycle_key,
            event_type="fund_from_plan",
            amount_cents=total_funded,
            detail=f"Funded {funded_count} categories from {cycle_key} Annual Plan ({total_funded} cents)",
        )

    return compute_budget_cycle(conn, cycle_key)
