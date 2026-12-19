from __future__ import annotations

import sqlite3
from datetime import date

from fastapi import HTTPException, status

from app.budget.schemas import (
    CategoryCreate,
    CategoryGroupCreate,
    CategoryGroupPatch,
    CategoryGroupResponse,
    CategoryPatch,
    CategoryResponse,
    IncomeStreamCreate,
    IncomeStreamResponse,
    PayeeRuleCreate,
    PayeeRuleResponse,
)
from app.core.text import normalize_merchant
from app.db import immediate_transaction


def _row_to_group(row: sqlite3.Row) -> CategoryGroupResponse:
    return CategoryGroupResponse(
        id=int(row["id"]),
        name=row["name"],
        plan_section=row["plan_section"],
        sort_order=int(row["sort_order"]),
        archived=bool(row["archived"]),
    )


def _row_to_category(row: sqlite3.Row) -> CategoryResponse:
    return CategoryResponse(
        id=int(row["id"]),
        group_id=int(row["group_id"]),
        name=row["name"],
        rollover_policy=row["rollover_policy"],
        target_type=row["target_type"],
        target_cents=int(row["target_cents"]),
        target_date=date.fromisoformat(row["target_date"]) if row["target_date"] else None,
        sort_order=int(row["sort_order"]),
        archived=bool(row["archived"]),
    )


def list_category_groups(
    conn: sqlite3.Connection,
    include_archived: bool = False,
) -> list[CategoryGroupResponse]:
    sql = "SELECT * FROM category_groups"
    if not include_archived:
        sql += " WHERE archived = 0"
    sql += " ORDER BY sort_order ASC, id ASC"
    return [_row_to_group(r) for r in conn.execute(sql).fetchall()]


def create_category_group(
    conn: sqlite3.Connection,
    payload: CategoryGroupCreate,
) -> CategoryGroupResponse:
    try:
        with immediate_transaction(conn):
            cur = conn.execute(
                """
                INSERT INTO category_groups (name, plan_section, sort_order)
                VALUES (?, ?, ?)
                """,
                (payload.name.strip(), payload.plan_section, payload.sort_order),
            )
            group_id = int(cur.lastrowid) if cur.lastrowid is not None else 0
    except sqlite3.IntegrityError as exc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Category group '{payload.name.strip()}' already exists.",
        ) from exc

    row = conn.execute("SELECT * FROM category_groups WHERE id = ?", (group_id,)).fetchone()
    assert row is not None
    return _row_to_group(row)


def patch_category_group(
    conn: sqlite3.Connection,
    group_id: int,
    payload: CategoryGroupPatch,
) -> CategoryGroupResponse:
    row = conn.execute("SELECT * FROM category_groups WHERE id = ?", (group_id,)).fetchone()
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Category group {group_id} not found",
        )

    fields_set = payload.model_fields_set
    new_name = (
        payload.name.strip()
        if ("name" in fields_set and payload.name is not None)
        else str(row["name"])
    )
    if not new_name:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="Category group name cannot be blank.",
        )
    new_section = (
        payload.plan_section
        if ("plan_section" in fields_set and payload.plan_section is not None)
        else str(row["plan_section"])
    )
    new_sort_order = (
        payload.sort_order
        if ("sort_order" in fields_set and payload.sort_order is not None)
        else int(row["sort_order"])
    )
    new_archived = (
        int(payload.archived)
        if ("archived" in fields_set and payload.archived is not None)
        else int(row["archived"])
    )

    try:
        with immediate_transaction(conn):
            conn.execute(
                """
                UPDATE category_groups
                SET name = ?, plan_section = ?, sort_order = ?, archived = ?
                WHERE id = ?
                """,
                (new_name, new_section, new_sort_order, new_archived, group_id),
            )
    except sqlite3.IntegrityError as exc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Category group '{new_name}' already exists.",
        ) from exc

    updated = conn.execute("SELECT * FROM category_groups WHERE id = ?", (group_id,)).fetchone()
    assert updated is not None
    return _row_to_group(updated)


def delete_category_group(
    conn: sqlite3.Connection,
    group_id: int,
) -> None:
    row = conn.execute("SELECT id, name FROM category_groups WHERE id = ?", (group_id,)).fetchone()
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Category group {group_id} not found",
        )

    child_cnt_row = conn.execute(
        "SELECT COUNT(*) AS cnt FROM categories WHERE group_id = ?",
        (group_id,),
    ).fetchone()
    child_cnt = int(child_cnt_row["cnt"]) if child_cnt_row is not None else 0
    if child_cnt > 0:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                f"Cannot delete category group '{row['name']}' because it contains "
                f"{child_cnt} {'category' if child_cnt == 1 else 'categories'}. "
                "Move its categories to another group first."
            ),
        )

    with immediate_transaction(conn):
        conn.execute("DELETE FROM category_groups WHERE id = ?", (group_id,))


def list_categories(
    conn: sqlite3.Connection,
    include_archived: bool = False,
) -> list[CategoryResponse]:
    sql = "SELECT * FROM categories"
    if not include_archived:
        sql += " WHERE archived = 0"
    sql += " ORDER BY group_id ASC, sort_order ASC, id ASC"
    return [_row_to_category(r) for r in conn.execute(sql).fetchall()]


def create_category(
    conn: sqlite3.Connection,
    payload: CategoryCreate,
) -> CategoryResponse:
    grp = conn.execute(
        "SELECT id FROM category_groups WHERE id = ?",
        (payload.group_id,),
    ).fetchone()
    if grp is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Category group {payload.group_id} not found",
        )

    try:
        with immediate_transaction(conn):
            cur = conn.execute(
                """
                INSERT INTO categories (
                    group_id, name, rollover_policy, target_type,
                    target_cents, target_date, sort_order
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    payload.group_id,
                    payload.name.strip(),
                    payload.rollover_policy,
                    payload.target_type,
                    payload.target_cents,
                    payload.target_date.isoformat() if payload.target_date else None,
                    payload.sort_order,
                ),
            )
            cat_id = int(cur.lastrowid) if cur.lastrowid is not None else 0
    except sqlite3.IntegrityError as exc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Category '{payload.name.strip()}' already exists or violates constraints.",
        ) from exc

    row = conn.execute("SELECT * FROM categories WHERE id = ?", (cat_id,)).fetchone()
    assert row is not None
    return _row_to_category(row)


def patch_category(
    conn: sqlite3.Connection,
    category_id: int,
    payload: CategoryPatch,
) -> CategoryResponse:
    row = conn.execute("SELECT * FROM categories WHERE id = ?", (category_id,)).fetchone()
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Category {category_id} not found",
        )

    fields_set = payload.model_fields_set
    new_group_id = payload.group_id if ("group_id" in fields_set and payload.group_id is not None) else int(row["group_id"])
    new_name = payload.name.strip() if ("name" in fields_set and payload.name is not None) else str(row["name"])
    if not new_name:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="Category name cannot be blank.",
        )
    new_rollover = payload.rollover_policy if ("rollover_policy" in fields_set and payload.rollover_policy is not None) else str(row["rollover_policy"])
    new_target_type = payload.target_type if ("target_type" in fields_set and payload.target_type is not None) else str(row["target_type"])
    new_target_cents = payload.target_cents if ("target_cents" in fields_set and payload.target_cents is not None) else int(row["target_cents"])
    new_target_date = (
        (payload.target_date.isoformat() if payload.target_date else None)
        if "target_date" in fields_set
        else row["target_date"]
    )
    new_sort_order = payload.sort_order if ("sort_order" in fields_set and payload.sort_order is not None) else int(row["sort_order"])
    new_archived = int(payload.archived) if ("archived" in fields_set and payload.archived is not None) else int(row["archived"])

    # Normalize target fields when switching target_type
    if new_target_type == "none":
        new_target_cents = 0
        new_target_date = None
    elif new_target_type in ("refill", "fixed"):
        new_target_date = None
    elif new_target_type == "by_date" and (new_target_cents <= 0 or new_target_date is None):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="by_date target requires target_cents > 0 and target_date",
        )

    try:
        with immediate_transaction(conn):
            conn.execute(
                """
                UPDATE categories
                SET group_id = ?, name = ?, rollover_policy = ?,
                    target_type = ?, target_cents = ?, target_date = ?,
                    sort_order = ?, archived = ?
                WHERE id = ?
                """,
                (
                    new_group_id,
                    new_name,
                    new_rollover,
                    new_target_type,
                    new_target_cents,
                    new_target_date,
                    new_sort_order,
                    new_archived,
                    category_id,
                ),
            )
    except sqlite3.IntegrityError as exc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Category update conflict: {exc}",
        ) from exc

    updated = conn.execute("SELECT * FROM categories WHERE id = ?", (category_id,)).fetchone()
    assert updated is not None
    return _row_to_category(updated)


def delete_category(
    conn: sqlite3.Connection,
    category_id: int,
) -> None:
    row = conn.execute("SELECT id, name FROM categories WHERE id = ?", (category_id,)).fetchone()
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Category {category_id} not found",
        )

    split_cnt_row = conn.execute(
        "SELECT COUNT(*) AS cnt FROM transaction_splits WHERE category_id = ?",
        (category_id,),
    ).fetchone()
    split_cnt = int(split_cnt_row["cnt"]) if split_cnt_row is not None else 0
    if split_cnt > 0:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                f"Cannot delete category '{row['name']}' because it is used in "
                f"{split_cnt} transaction {'split' if split_cnt == 1 else 'splits'}. "
                "Edit or clear those splits first."
            ),
        )

    with immediate_transaction(conn):
        conn.execute(
            "UPDATE transactions SET category = NULL WHERE category_id = ?",
            (category_id,),
        )
        conn.execute("DELETE FROM categories WHERE id = ?", (category_id,))


def list_income_streams(
    conn: sqlite3.Connection,
    include_archived: bool = False,
) -> list[IncomeStreamResponse]:
    sql = "SELECT * FROM income_streams"
    if not include_archived:
        sql += " WHERE archived = 0"
    sql += " ORDER BY sort_order ASC, id ASC"
    return [
        IncomeStreamResponse(
            id=int(r["id"]),
            name=r["name"],
            sort_order=int(r["sort_order"]),
            archived=bool(r["archived"]),
        )
        for r in conn.execute(sql).fetchall()
    ]


def create_income_stream(
    conn: sqlite3.Connection,
    payload: IncomeStreamCreate,
) -> IncomeStreamResponse:
    try:
        with immediate_transaction(conn):
            cur = conn.execute(
                "INSERT INTO income_streams (name, sort_order) VALUES (?, ?)",
                (payload.name.strip(), payload.sort_order),
            )
            stream_id = int(cur.lastrowid) if cur.lastrowid is not None else 0
    except sqlite3.IntegrityError as exc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Income stream '{payload.name.strip()}' already exists.",
        ) from exc

    row = conn.execute("SELECT * FROM income_streams WHERE id = ?", (stream_id,)).fetchone()
    assert row is not None
    return IncomeStreamResponse(
        id=int(row["id"]),
        name=row["name"],
        sort_order=int(row["sort_order"]),
        archived=bool(row["archived"]),
    )


def list_payee_rules(conn: sqlite3.Connection) -> list[PayeeRuleResponse]:
    rows = conn.execute(
        """
        SELECT r.id, r.match_type, r.pattern, r.category_id, c.name AS category_name, r.priority
        FROM payee_rules r
        JOIN categories c ON c.id = r.category_id
        ORDER BY r.priority ASC, r.id ASC
        """
    ).fetchall()
    return [
        PayeeRuleResponse(
            id=int(r["id"]),
            match_type=r["match_type"],
            pattern=r["pattern"],
            category_id=int(r["category_id"]),
            category_name=r["category_name"],
            priority=int(r["priority"]),
        )
        for r in rows
    ]


def create_payee_rule(
    conn: sqlite3.Connection,
    payload: PayeeRuleCreate,
) -> PayeeRuleResponse:
    cat = conn.execute(
        "SELECT id, name FROM categories WHERE id = ?",
        (payload.category_id,),
    ).fetchone()
    if cat is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Category {payload.category_id} not found",
        )

    normalized_pattern = normalize_merchant(payload.pattern)
    try:
        with immediate_transaction(conn):
            cur = conn.execute(
                """
                INSERT INTO payee_rules (match_type, pattern, category_id, priority)
                VALUES (?, ?, ?, ?)
                """,
                (payload.match_type, normalized_pattern, payload.category_id, payload.priority),
            )
            rule_id = int(cur.lastrowid) if cur.lastrowid is not None else 0
    except sqlite3.IntegrityError as exc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Payee rule ({payload.match_type}, {normalized_pattern!r}) already exists.",
        ) from exc

    return PayeeRuleResponse(
        id=rule_id,
        match_type=payload.match_type,
        pattern=normalized_pattern,
        category_id=payload.category_id,
        category_name=str(cat["name"]),
        priority=payload.priority,
    )


def delete_payee_rule(conn: sqlite3.Connection, rule_id: int) -> None:
    row = conn.execute("SELECT id FROM payee_rules WHERE id = ?", (rule_id,)).fetchone()
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Payee rule {rule_id} not found",
        )
    with immediate_transaction(conn):
        conn.execute("DELETE FROM payee_rules WHERE id = ?", (rule_id,))


def match_payee_rule(
    conn: sqlite3.Connection,
    merchant_normalized: str,
) -> tuple[int, str] | None:
    """Return (category_id, category_name) for the highest-priority matching payee rule."""
    target = normalize_merchant(merchant_normalized)
    rows = conn.execute(
        """
        SELECT r.match_type, r.pattern, r.category_id, c.name AS category_name
        FROM payee_rules r
        JOIN categories c ON c.id = r.category_id
        WHERE c.archived = 0
        ORDER BY r.priority ASC, r.id ASC
        """
    ).fetchall()

    for r in rows:
        pattern = str(r["pattern"]).upper()
        mtype = str(r["match_type"])
        if mtype == "exact" and target == pattern:
            return int(r["category_id"]), str(r["category_name"])
        if mtype == "prefix" and target.startswith(pattern):
            return int(r["category_id"]), str(r["category_name"])
        if mtype == "contains" and pattern in target:
            return int(r["category_id"]), str(r["category_name"])
    return None
