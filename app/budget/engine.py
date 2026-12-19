from __future__ import annotations

import logging
import sqlite3
from collections import defaultdict
from datetime import date, datetime

from fastapi import HTTPException, status

from app.budget.categories import list_categories, list_category_groups
from app.budget.schemas import (
    AllocationEventResponse,
    AutofillRequest,
    BudgetCycleResponse,
    CardReserveResponse,
    EnvelopeMoveRequest,
    EnvelopeRowResponse,
)
from app.core.cycle import (
    cycle_bounds,
    cycle_distance_inclusive,
    cycle_key_for_date,
    iter_cycles_inclusive,
    shift_cycle_key,
)
from app.db import immediate_transaction

logger = logging.getLogger("tjhelete.budget.engine")


def allocate_proportional_cents(
    total_cents: int,
    weights: list[tuple[int, int]],
) -> dict[int, int]:
    """Distribute total_cents across positive integer weights using largest-remainder rounding."""
    if not weights:
        return {}
    total_weight = sum(w for _, w in weights)
    if total_weight <= 0:
        # Equal fallback if weights are degenerate
        n = len(weights)
        base = int(total_cents / n) if total_cents >= 0 else -int((-total_cents) / n)
        result = {k: base for k, _ in weights}
        rem = total_cents - sum(result.values())
        step = 1 if rem > 0 else -1
        for k, _ in weights[: abs(rem)]:
            result[k] += step
        return result

    sign = 1 if total_cents >= 0 else -1
    abs_total = abs(total_cents)

    floors: dict[int, int] = {}
    remainders: list[tuple[int, int, int]] = []  # (remainder, weight, key)
    for key, w in weights:
        numerator = abs_total * w
        q, r = divmod(numerator, total_weight)
        floors[key] = q
        remainders.append((r, w, key))

    leftover = abs_total - sum(floors.values())
    remainders.sort(key=lambda item: (item[0], item[1], -item[2]), reverse=True)
    for _, _, key in remainders[:leftover]:
        floors[key] += 1

    return {k: sign * v for k, v in floors.items()}


def _compute_needed_cents(
    *,
    cycle_key: str,
    target_type: str,
    target_cents: int,
    target_date: date | None,
    rollover_in_cents: int,
    assigned_cents: int,
) -> int:
    if target_type == "none":
        return 0
    if target_type == "refill":
        return max(0, target_cents - (rollover_in_cents + assigned_cents))
    if target_type == "fixed":
        return max(0, target_cents - assigned_cents)
    if target_type == "by_date" and target_date is not None:
        target_cycle = cycle_key_for_date(target_date)
        remaining_cycles = max(1, cycle_distance_inclusive(cycle_key, target_cycle))
        remaining_gap = max(0, target_cents - rollover_in_cents)
        cycle_goal = (remaining_gap + remaining_cycles - 1) // remaining_cycles
        return max(0, cycle_goal - assigned_cents)
    return 0


def _earliest_relevant_cycle(conn: sqlite3.Connection, target_cycle: str) -> str:
    candidates = [target_cycle]
    for query in (
        """
        SELECT MIN(t.cycle_key) AS m
        FROM transactions t
        JOIN accounts a ON a.id = t.account_id
        WHERE a.account_scope = 'on_budget'
          AND t.reconciliation_status != 'voided'
          AND (
              a.cutover_date IS NULL
              OR t.tx_type = 'opening_balance'
              OR t.effective_date > a.cutover_date
          )
        """,
        "SELECT MIN(cycle_key) AS m FROM cycle_allocations",
        "SELECT MIN(cycle_key) AS m FROM card_reserve_allocations",
    ):
        row = conn.execute(query).fetchone()
        if row is not None and row["m"] is not None:
            candidates.append(str(row["m"]))
    return min(candidates)


def compute_budget_cycle(
    conn: sqlite3.Connection,
    cycle_key: str,
) -> BudgetCycleResponse:
    """Compute the full lagged-income ZBB state, rollovers, and card reserves for cycle_key."""
    try:
        start_date, end_date = cycle_bounds(cycle_key)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc

    source_income_cycle = shift_cycle_key(cycle_key, -1)
    earliest = _earliest_relevant_cycle(conn, cycle_key)
    timeline = iter_cycles_inclusive(earliest, cycle_key)

    # Load categories (including archived if they had historical activity/allocations,
    # while UI displays non-archived groups/envelopes cleanly — we simulate all categories
    # so conservation holds even if a category is later archived!)
    all_categories = list_categories(conn, include_archived=True)
    visible_groups = list_category_groups(conn, include_archived=False)
    visible_cat_ids = {c.id for c in all_categories if not c.archived}

    # On-budget credit accounts
    credit_accounts = conn.execute(
        """
        SELECT id, name, card_last4
        FROM accounts
        WHERE account_scope = 'on_budget' AND account_type = 'credit'
        ORDER BY id ASC
        """
    ).fetchall()
    credit_acc_ids = [int(r["id"]) for r in credit_accounts]

    # Preload cycle_allocations through cycle_key
    cat_allocs: dict[tuple[str, int], int] = defaultdict(int)
    for row in conn.execute(
        "SELECT cycle_key, category_id, assigned_cents FROM cycle_allocations WHERE cycle_key <= ?",
        (cycle_key,),
    ).fetchall():
        cat_allocs[(str(row["cycle_key"]), int(row["category_id"]))] = int(row["assigned_cents"])

    # Preload card_reserve_allocations through cycle_key
    card_allocs: dict[tuple[str, int], int] = defaultdict(int)
    for row in conn.execute(
        "SELECT cycle_key, account_id, assigned_cents FROM card_reserve_allocations WHERE cycle_key <= ?",
        (cycle_key,),
    ).fetchall():
        card_allocs[(str(row["cycle_key"]), int(row["account_id"]))] = int(row["assigned_cents"])

    # Preload all non-voided on-budget transactions through cycle_key
    tx_rows = conn.execute(
        """
        SELECT
            t.id,
            t.account_id,
            t.amount_cents,
            t.tx_type,
            t.category_id,
            t.cycle_key,
            t.related_tx_id,
            a.account_type,
            rela.account_scope AS related_account_scope
        FROM transactions t
        JOIN accounts a ON a.id = t.account_id
        LEFT JOIN transactions rel ON rel.id = t.related_tx_id
        LEFT JOIN accounts rela ON rela.id = rel.account_id
        WHERE a.account_scope = 'on_budget'
          AND t.reconciliation_status != 'voided'
          AND t.cycle_key <= ?
          AND (
              a.cutover_date IS NULL
              OR t.tx_type = 'opening_balance'
              OR t.effective_date > a.cutover_date
          )
        """,
        (cycle_key,),
    ).fetchall()

    # Preload all splits for those transactions
    splits_by_tx: dict[int, list[tuple[int, int]]] = defaultdict(list)
    for sr in conn.execute(
        """
        SELECT s.transaction_id, s.category_id, s.amount_cents
        FROM transaction_splits s
        JOIN transactions t ON t.id = s.transaction_id
        WHERE t.reconciliation_status != 'voided' AND t.cycle_key <= ?
        """,
        (cycle_key,),
    ).fetchall():
        splits_by_tx[int(sr["transaction_id"])].append(
            (int(sr["category_id"]), int(sr["amount_cents"]))
        )

    # Aggregate transaction flows by cycle
    opening_liquid_cash = 0
    income_by_cycle: dict[str, int] = defaultdict(int)
    liquid_cat_activity: dict[tuple[str, int], int] = defaultdict(int)
    credit_cat_activity: dict[tuple[str, int, int], int] = defaultdict(int)  # (cycle, cat_id, card_id)
    card_payments_by_cycle: dict[tuple[str, int], int] = defaultdict(int)  # positive inflow reduces reserve
    card_working_balance: dict[int, int] = defaultdict(int)

    uncat_count_target = 0
    uncat_cents_target = 0

    # Identify uncategorized expense + linked same-cycle refund(s) that net to $0.00
    # (e.g. a bank monthly fee immediately offset by a fee rebate). Those carry $0 budget
    # impact and should not trigger an "uncategorized" warning.
    target_uncat_expenses: dict[int, int] = {}
    target_uncat_refunds_by_parent: dict[int, list[tuple[int, int]]] = defaultdict(list)
    for tx in tx_rows:
        if str(tx["cycle_key"]) != cycle_key:
            continue
        tx_id = int(tx["id"])
        if tx["category_id"] is not None or splits_by_tx.get(tx_id):
            continue
        tx_type = str(tx["tx_type"])
        amt = int(tx["amount_cents"])
        if tx_type == "expense":
            target_uncat_expenses[tx_id] = amt
        elif tx_type == "refund" and tx["related_tx_id"] is not None:
            target_uncat_refunds_by_parent[int(tx["related_tx_id"])].append((tx_id, amt))

    offset_uncat_ids: set[int] = set()
    for parent_id, parent_amt in target_uncat_expenses.items():
        linked_refunds = target_uncat_refunds_by_parent.get(parent_id)
        if not linked_refunds:
            continue
        if parent_amt + sum(ref_amt for _, ref_amt in linked_refunds) == 0:
            offset_uncat_ids.add(parent_id)
            for ref_id, _ in linked_refunds:
                offset_uncat_ids.add(ref_id)

    for tx in tx_rows:
        tx_id = int(tx["id"])
        acc_id = int(tx["account_id"])
        acc_type = str(tx["account_type"])
        tx_type = str(tx["tx_type"])
        amt = int(tx["amount_cents"])
        ck = str(tx["cycle_key"])
        is_liquid = acc_type in ("chequing", "savings", "cash")
        is_credit = acc_type == "credit"
        tx_splits = splits_by_tx.get(tx_id, [])

        if is_credit:
            card_working_balance[acc_id] += amt

        if tx_type == "opening_balance":
            if is_liquid:
                opening_liquid_cash += amt
            continue

        if tx_type == "income":
            if is_liquid:
                income_by_cycle[ck] += amt
            continue

        is_tracking_transfer = (
            tx_type == "transfer"
            and (
                tx["related_account_scope"] == "tracking"
                or (tx["related_tx_id"] is None and (tx["category_id"] is not None or bool(tx_splits)))
            )
        )

        if tx_type == "transfer" and not is_tracking_transfer:
            if is_credit:
                card_payments_by_cycle[(ck, acc_id)] += amt
            continue

        # Categorized or uncategorized envelope activity (expense, refund, or tracking transfer)
        if tx_splits:
            for split_cat_id, split_amt in tx_splits:
                if is_liquid:
                    liquid_cat_activity[(ck, split_cat_id)] += split_amt
                elif is_credit:
                    credit_cat_activity[(ck, split_cat_id, acc_id)] += split_amt
        elif tx["category_id"] is not None:
            cat_id = int(tx["category_id"])
            if is_liquid:
                liquid_cat_activity[(ck, cat_id)] += amt
            elif is_credit:
                credit_cat_activity[(ck, cat_id, acc_id)] += amt
        else:
            if ck == cycle_key and tx_id not in offset_uncat_ids:
                uncat_count_target += 1
                uncat_cents_target += amt

    # Step through timeline cycle-by-cycle to propagate rollovers, cash overspending, and card reserves
    rollover_in: dict[int, int] = {c.id: 0 for c in all_categories}
    cum_cash_overspent_prior = 0
    cum_cat_assigned = 0
    cum_card_assigned = 0
    cum_prior_income = 0
    cum_card_reserve: dict[int, int] = {cid: 0 for cid in credit_acc_ids}

    target_envelopes: list[EnvelopeRowResponse] = []
    target_card_funded_spend: dict[int, int] = defaultdict(int)

    for ck in timeline:
        if ck < cycle_key:
            cum_prior_income += income_by_cycle[ck]

        # Add direct card reserve assignments for this cycle
        for card_id in credit_acc_ids:
            c_assign = card_allocs.get((ck, card_id), 0)
            cum_card_assigned += c_assign
            cum_card_reserve[card_id] += c_assign
            # Subtract credit card payment transfers (positive inflow on card reduces reserve)
            cum_card_reserve[card_id] -= card_payments_by_cycle.get((ck, card_id), 0)

        next_rollover: dict[int, int] = {}

        for cat in all_categories:
            cid = cat.id
            r_in = rollover_in.get(cid, 0)
            assigned = cat_allocs.get((ck, cid), 0)
            cum_cat_assigned += assigned

            liq_act = liquid_cat_activity.get((ck, cid), 0)
            card_acts: dict[int, int] = {
                card_id: credit_cat_activity.get((ck, cid, card_id), 0)
                for card_id in credit_acc_ids
                if credit_cat_activity.get((ck, cid, card_id), 0) != 0
            }
            cred_act_total = sum(card_acts.values())
            total_act = liq_act + cred_act_total
            available = r_in + assigned + total_act

            # Compute category-level uncovered credit overspending & per-card reserve deltas
            positive_spend_weights = [
                (card_id, -c_act) for card_id, c_act in card_acts.items() if c_act < 0
            ]
            total_credit_spend = sum(w for _, w in positive_spend_weights)
            uncovered_credit = min(total_credit_spend, max(0, -available))
            uncovered_by_card = (
                allocate_proportional_cents(uncovered_credit, positive_spend_weights)
                if uncovered_credit > 0 and positive_spend_weights
                else {}
            )

            for card_id, c_act in card_acts.items():
                net_spend = -c_act
                card_delta = net_spend - uncovered_by_card.get(card_id, 0)
                cum_card_reserve[card_id] += card_delta
                if ck == cycle_key:
                    target_card_funded_spend[card_id] += card_delta

            if ck < cycle_key:
                if available > 0:
                    next_rollover[cid] = available
                else:
                    next_rollover[cid] = 0
                    cash_overspent = (-available) - uncovered_credit
                    cum_cash_overspent_prior += cash_overspent
            else:
                needed = _compute_needed_cents(
                    cycle_key=cycle_key,
                    target_type=cat.target_type,
                    target_cents=cat.target_cents,
                    target_date=cat.target_date,
                    rollover_in_cents=r_in,
                    assigned_cents=assigned,
                )
                if cid in visible_cat_ids or assigned != 0 or total_act != 0 or available != 0:
                    target_envelopes.append(
                        EnvelopeRowResponse(
                            category_id=cid,
                            group_id=cat.group_id,
                            name=cat.name,
                            rollover_policy=cat.rollover_policy,
                            target_type=cat.target_type,
                            target_cents=cat.target_cents,
                            target_date=cat.target_date,
                            rollover_in_cents=r_in,
                            assigned_cents=assigned,
                            activity_cents=total_act,
                            available_cents=available,
                            needed_cents=needed,
                            uncovered_credit_overspent_cents=uncovered_credit,
                        )
                    )

        if ck < cycle_key:
            rollover_in = next_rollover

    ready_to_assign = (
        opening_liquid_cash
        + cum_prior_income
        - cum_cat_assigned
        - cum_card_assigned
        - cum_cash_overspent_prior
    )
    next_cycle_holding = income_by_cycle[cycle_key]
    prior_cycle_actual_income = income_by_cycle[source_income_cycle]

    card_reserves: list[CardReserveResponse] = []
    for row in credit_accounts:
        card_id = int(row["id"])
        wb = card_working_balance.get(card_id, 0)
        res_avail = cum_card_reserve.get(card_id, 0)
        debt_needed = abs(min(0, wb))
        shortfall = max(0, debt_needed - res_avail)
        card_reserves.append(
            CardReserveResponse(
                account_id=card_id,
                name=row["name"],
                card_last4=row["card_last4"],
                working_balance_cents=wb,
                assigned_cents=card_allocs.get((cycle_key, card_id), 0),
                funded_spend_cents=target_card_funded_spend.get(card_id, 0),
                payments_cents=card_payments_by_cycle.get((cycle_key, card_id), 0),
                reserve_available_cents=res_avail,
                shortfall_cents=shortfall,
            )
        )

    event_rows = conn.execute(
        """
        SELECT * FROM allocation_events
        WHERE cycle_key = ?
        ORDER BY id DESC
        LIMIT 50
        """,
        (cycle_key,),
    ).fetchall()
    recent_events = [
        AllocationEventResponse(
            id=int(er["id"]),
            cycle_key=er["cycle_key"],
            event_type=er["event_type"],
            from_category_id=int(er["from_category_id"]) if er["from_category_id"] is not None else None,
            to_category_id=int(er["to_category_id"]) if er["to_category_id"] is not None else None,
            account_id=int(er["account_id"]) if er["account_id"] is not None else None,
            amount_cents=int(er["amount_cents"]),
            detail=er["detail"],
            created_at=datetime.fromisoformat(er["created_at"]),
        )
        for er in event_rows
    ]

    return BudgetCycleResponse(
        cycle_key=cycle_key,
        cycle_start_date=start_date,
        cycle_end_date=end_date,
        source_income_cycle_key=source_income_cycle,
        prior_cycle_actual_income_cents=prior_cycle_actual_income,
        opening_liquid_cash_cents=opening_liquid_cash,
        next_cycle_holding_cents=next_cycle_holding,
        ready_to_assign_cents=ready_to_assign,
        total_assigned_cents=sum(e.assigned_cents for e in target_envelopes),
        total_activity_cents=sum(e.activity_cents for e in target_envelopes),
        total_available_cents=sum(e.available_cents for e in target_envelopes),
        total_underfunded_cents=sum(e.needed_cents for e in target_envelopes),
        uncategorized_count=uncat_count_target,
        uncategorized_cents=uncat_cents_target,
        groups=visible_groups,
        envelopes=target_envelopes,
        card_reserves=card_reserves,
        recent_events=recent_events,
    )


def _upsert_category_allocation(
    conn: sqlite3.Connection,
    cycle_key: str,
    category_id: int,
    assigned_cents: int,
) -> None:
    conn.execute(
        """
        INSERT INTO cycle_allocations (cycle_key, category_id, assigned_cents, updated_at)
        VALUES (?, ?, ?, datetime('now'))
        ON CONFLICT(cycle_key, category_id)
        DO UPDATE SET assigned_cents = excluded.assigned_cents, updated_at = datetime('now')
        """,
        (cycle_key, category_id, assigned_cents),
    )


def _record_event(
    conn: sqlite3.Connection,
    *,
    cycle_key: str,
    event_type: str,
    amount_cents: int,
    detail: str,
    from_category_id: int | None = None,
    to_category_id: int | None = None,
    account_id: int | None = None,
) -> None:
    conn.execute(
        """
        INSERT INTO allocation_events (
            cycle_key, event_type, from_category_id, to_category_id,
            account_id, amount_cents, detail
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        (
            cycle_key,
            event_type,
            from_category_id,
            to_category_id,
            account_id,
            amount_cents,
            detail,
        ),
    )


def set_category_assignment(
    conn: sqlite3.Connection,
    cycle_key: str,
    category_id: int,
    assigned_cents: int,
) -> BudgetCycleResponse:
    try:
        cycle_bounds(cycle_key)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=str(exc)) from exc

    cat = conn.execute("SELECT id, name FROM categories WHERE id = ?", (category_id,)).fetchone()
    if cat is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Category {category_id} not found",
        )

    with immediate_transaction(conn):
        prev_row = conn.execute(
            "SELECT assigned_cents FROM cycle_allocations WHERE cycle_key = ? AND category_id = ?",
            (cycle_key, category_id),
        ).fetchone()
        prev = int(prev_row["assigned_cents"]) if prev_row is not None else 0
        delta = assigned_cents - prev
        _upsert_category_allocation(conn, cycle_key, category_id, assigned_cents)
        _record_event(
            conn,
            cycle_key=cycle_key,
            event_type="inline_assign",
            to_category_id=category_id,
            amount_cents=delta,
            detail=f"Assigned {assigned_cents} cents to {cat['name']} (delta {delta:+d})",
        )

    return compute_budget_cycle(conn, cycle_key)


def set_card_reserve_assignment(
    conn: sqlite3.Connection,
    cycle_key: str,
    account_id: int,
    assigned_cents: int,
) -> BudgetCycleResponse:
    try:
        cycle_bounds(cycle_key)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=str(exc)) from exc

    acc = conn.execute(
        "SELECT id, name, account_type, account_scope FROM accounts WHERE id = ?",
        (account_id,),
    ).fetchone()
    if acc is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Account {account_id} not found",
        )
    if acc["account_type"] != "credit" or acc["account_scope"] != "on_budget":
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="Card reserve allocations are only valid for on-budget credit accounts.",
        )

    with immediate_transaction(conn):
        prev_row = conn.execute(
            "SELECT assigned_cents FROM card_reserve_allocations WHERE cycle_key = ? AND account_id = ?",
            (cycle_key, account_id),
        ).fetchone()
        prev = int(prev_row["assigned_cents"]) if prev_row is not None else 0
        delta = assigned_cents - prev
        conn.execute(
            """
            INSERT INTO card_reserve_allocations (cycle_key, account_id, assigned_cents, updated_at)
            VALUES (?, ?, ?, datetime('now'))
            ON CONFLICT(cycle_key, account_id)
            DO UPDATE SET assigned_cents = excluded.assigned_cents, updated_at = datetime('now')
            """,
            (cycle_key, account_id, assigned_cents),
        )
        _record_event(
            conn,
            cycle_key=cycle_key,
            event_type="card_reserve_assign",
            account_id=account_id,
            amount_cents=delta,
            detail=f"Assigned {assigned_cents} cents to {acc['name']} payment reserve (delta {delta:+d})",
        )

    return compute_budget_cycle(conn, cycle_key)


def move_between_envelopes(
    conn: sqlite3.Connection,
    cycle_key: str,
    payload: EnvelopeMoveRequest,
) -> BudgetCycleResponse:
    try:
        cycle_bounds(cycle_key)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=str(exc)) from exc

    from_cat = conn.execute(
        "SELECT id, name FROM categories WHERE id = ?",
        (payload.from_category_id,),
    ).fetchone()
    to_cat = conn.execute(
        "SELECT id, name FROM categories WHERE id = ?",
        (payload.to_category_id,),
    ).fetchone()
    if from_cat is None or to_cat is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Source or destination category not found",
        )

    with immediate_transaction(conn):
        from_row = conn.execute(
            "SELECT assigned_cents FROM cycle_allocations WHERE cycle_key = ? AND category_id = ?",
            (cycle_key, payload.from_category_id),
        ).fetchone()
        to_row = conn.execute(
            "SELECT assigned_cents FROM cycle_allocations WHERE cycle_key = ? AND category_id = ?",
            (cycle_key, payload.to_category_id),
        ).fetchone()

        from_prev = int(from_row["assigned_cents"]) if from_row is not None else 0
        to_prev = int(to_row["assigned_cents"]) if to_row is not None else 0

        _upsert_category_allocation(conn, cycle_key, payload.from_category_id, from_prev - payload.amount_cents)
        _upsert_category_allocation(conn, cycle_key, payload.to_category_id, to_prev + payload.amount_cents)
        _record_event(
            conn,
            cycle_key=cycle_key,
            event_type="move",
            from_category_id=payload.from_category_id,
            to_category_id=payload.to_category_id,
            amount_cents=payload.amount_cents,
            detail=f"Moved {payload.amount_cents} cents from {from_cat['name']} to {to_cat['name']}",
        )

    return compute_budget_cycle(conn, cycle_key)


def autofill_cycle(
    conn: sqlite3.Connection,
    cycle_key: str,
    payload: AutofillRequest,
) -> BudgetCycleResponse:
    try:
        cycle_bounds(cycle_key)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=str(exc)) from exc

    with immediate_transaction(conn):
        if payload.mode == "underfunded":
            current = compute_budget_cycle(conn, cycle_key)
            total_added = 0
            count = 0
            for env in current.envelopes:
                if env.needed_cents > 0:
                    _upsert_category_allocation(
                        conn,
                        cycle_key,
                        env.category_id,
                        env.assigned_cents + env.needed_cents,
                    )
                    total_added += env.needed_cents
                    count += 1
            if count > 0:
                _record_event(
                    conn,
                    cycle_key=cycle_key,
                    event_type="autofund_underfunded",
                    amount_cents=total_added,
                    detail=f"Auto-funded {count} underfunded categories ({total_added} cents)",
                )
        elif payload.mode == "copy_last_cycle":
            prev_cycle = shift_cycle_key(cycle_key, -1)
            prev_rows = conn.execute(
                """
                SELECT ca.category_id, ca.assigned_cents
                FROM cycle_allocations ca
                JOIN categories c ON c.id = ca.category_id
                WHERE ca.cycle_key = ? AND c.archived = 0
                """,
                (prev_cycle,),
            ).fetchall()
            total_copied = 0
            for row in prev_rows:
                amt = int(row["assigned_cents"])
                _upsert_category_allocation(conn, cycle_key, int(row["category_id"]), amt)
                total_copied += amt
            _record_event(
                conn,
                cycle_key=cycle_key,
                event_type="copy_last_cycle",
                amount_cents=total_copied,
                detail=f"Copied {len(prev_rows)} category assignments from {prev_cycle} ({total_copied} cents)",
            )

    return compute_budget_cycle(conn, cycle_key)


def clear_cycle_assignments(
    conn: sqlite3.Connection,
    cycle_key: str,
) -> BudgetCycleResponse:
    try:
        cycle_bounds(cycle_key)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=str(exc)) from exc

    with immediate_transaction(conn):
        prev_sum_row = conn.execute(
            "SELECT COALESCE(SUM(assigned_cents), 0) AS s FROM cycle_allocations WHERE cycle_key = ?",
            (cycle_key,),
        ).fetchone()
        prev_sum = int(prev_sum_row["s"]) if prev_sum_row else 0
        conn.execute("UPDATE cycle_allocations SET assigned_cents = 0, updated_at = datetime('now') WHERE cycle_key = ?", (cycle_key,))
        _record_event(
            conn,
            cycle_key=cycle_key,
            event_type="clear",
            amount_cents=-prev_sum,
            detail=f"Cleared all category assignments for {cycle_key}",
        )

    return compute_budget_cycle(conn, cycle_key)
