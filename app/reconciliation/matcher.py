from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass
from datetime import date, timedelta

from app.core.text import cards_match, merchant_similarity, normalize_merchant
from app.schemas import DuplicateCandidate, NormalizedBankRow, VarianceType
from app.statements.service import POST_RECEIPT_TIP_NAME

SETTLEMENT_ADJUSTMENT_NAME = "Statement settlement adjustment"


@dataclass(frozen=True)
class MatchEvaluation:
    candidate_tx_id: int
    score: int
    variance_type: VarianceType
    hard_blocked: bool
    reasons: list[str]
    merchant_sim: float
    day_diff: int
    same_account: bool


def _score_candidate(
    *,
    bank_amount_cents: int,
    bank_currency: str,
    bank_posted_date: date,
    bank_merchant_norm: str,
    account_id: int,
    account_card_last4: str | None,
    local_tx: sqlite3.Row,
    receipt: sqlite3.Row | None,
) -> MatchEvaluation:
    bank_abs = abs(bank_amount_cents)
    local_abs = abs(int(local_tx["amount_cents"]))
    local_currency = (
        str(receipt["currency"]) if receipt is not None else str(local_tx["currency"])
    ).upper()
    acc_currency = bank_currency.upper()
    occurred = date.fromisoformat(local_tx["occurred_date"])
    day_diff = abs((bank_posted_date - occurred).days)
    sim = merchant_similarity(bank_merchant_norm, local_tx["merchant_normalized"])

    reasons: list[str] = []
    score = 0

    # 1. Amount score (up to 60)
    is_fx = local_currency != acc_currency
    is_exact_amount = (not is_fx) and (bank_abs == local_abs)
    receipt_tip_cents = int(receipt["tip_cents"]) if receipt is not None else 0
    is_tip_band = (
        (not is_fx)
        and bank_amount_cents < 0
        and bank_abs > local_abs
        and 4 * (bank_abs - local_abs) <= local_abs
        and (receipt is None or receipt_tip_cents == 0)
    )

    if is_fx:
        score += 30
        reasons.append("fx_band:+30")
    elif is_exact_amount:
        score += 60
        reasons.append("amount_exact:+60")
    elif is_tip_band:
        score += 30
        reasons.append("amount_tip_band:+30")
    else:
        reasons.append("amount_mismatch:+0")

    # 2. Date proximity score (up to 25)
    if day_diff == 0:
        score += 25
        reasons.append("date_0d:+25")
    elif day_diff <= 2:
        score += 18
        reasons.append(f"date_{day_diff}d:+18")
    elif day_diff <= 5:
        score += 10
        reasons.append(f"date_{day_diff}d:+10")
    elif day_diff <= 7:
        score += 4
        reasons.append(f"date_{day_diff}d:+4")
    else:
        reasons.append(f"date_{day_diff}d:+0")

    # 3. Merchant similarity score (up to 20)
    if sim >= 0.75:
        score += 20
        reasons.append(f"merchant_high({sim:.2f}):+20")
    elif sim >= 0.50:
        score += 10
        reasons.append(f"merchant_mid({sim:.2f}):+10")
    else:
        reasons.append(f"merchant_low({sim:.2f}):+0")

    # 4. Hard blocks & variance classification
    hard_blocked = False
    variance_type: VarianceType = "none"

    receipt_card_last4 = receipt["card_last4"] if receipt is not None else None
    local_acc_id = local_tx["account_id"]

    # Hard Block 1: Wrong card
    if (
        receipt_card_last4 is not None
        and account_card_last4 is not None
        and not cards_match(receipt_card_last4, account_card_last4)
    ):
        hard_blocked = True
        variance_type = "wrong_account"
        reasons.append(
            f"hard_block:wrong_card(receipt={receipt_card_last4},account={account_card_last4})"
        )
    # Hard Block 4: FX variance
    elif is_fx:
        hard_blocked = True
        variance_type = "fx_variance"
        reasons.append(f"hard_block:fx_variance({local_currency}->{acc_currency})")
    # Hard Block 2: Bank lower than receipt (same currency)
    elif receipt is not None and bank_abs < int(receipt["total_cents"]):
        hard_blocked = True
        variance_type = "amount_mismatch"
        reasons.append("hard_block:bank_lower_than_receipt")
    # Hard Block 3: Extreme overrun > 25% (same currency)
    elif receipt is not None and 4 * bank_abs > 5 * int(receipt["total_cents"]):
        hard_blocked = True
        variance_type = "amount_mismatch"
        reasons.append("hard_block:extreme_overrun_gt_25pct")
    # Hard Block 5: NULL-account anti-theft
    elif local_acc_id is None and not (is_exact_amount and sim >= 0.85):
        hard_blocked = True
        variance_type = "ambiguous_score"
        reasons.append(f"hard_block:null_account_anti_theft(sim={sim:.2f})")
    else:
        # Non-hard-blocked variance label (for queued scores 50..79)
        if is_tip_band:
            variance_type = "tip_variance"
        elif not is_exact_amount:
            variance_type = "amount_mismatch"
        elif score < 80:
            variance_type = "ambiguous_score"

    return MatchEvaluation(
        candidate_tx_id=int(local_tx["id"]),
        score=score,
        variance_type=variance_type,
        hard_blocked=hard_blocked,
        reasons=reasons,
        merchant_sim=sim,
        day_diff=day_diff,
        same_account=(local_acc_id is not None and int(local_acc_id) == account_id),
    )


def evaluate_bank_row_against_local(
    conn: sqlite3.Connection,
    account: sqlite3.Row,
    posted_date: date,
    amount_cents: int,
    currency: str,
    merchant_normalized: str,
) -> MatchEvaluation | None:
    """Evaluate all eligible unmatched_local candidates for a statement row."""
    account_id = int(account["id"])
    account_card_last4 = account["card_last4"]
    win_start = (posted_date - timedelta(days=7)).isoformat()
    win_end = (posted_date + timedelta(days=2)).isoformat()
    is_negative = 1 if amount_cents < 0 else 0

    # Primary window: same account or NULL account
    primary_rows = conn.execute(
        """
        SELECT * FROM transactions
        WHERE reconciliation_status = 'unmatched_local'
          AND (account_id = ? OR account_id IS NULL)
          AND occurred_date BETWEEN ? AND ?
          AND (CASE WHEN amount_cents < 0 THEN 1 ELSE 0 END) = ?
        """,
        (account_id, win_start, win_end, is_negative),
    ).fetchall()

    # Cross-account wrong-card candidates on same date & exact amount
    cross_rows: list[sqlite3.Row] = []
    if account_card_last4 is not None:
        raw_cross = conn.execute(
            """
            SELECT t.*, r.card_last4 AS receipt_card_last4
            FROM transactions t
            JOIN receipts r ON r.transaction_id = t.id
            WHERE t.reconciliation_status = 'unmatched_local'
              AND t.account_id IS NOT NULL
              AND t.account_id != ?
              AND t.occurred_date = ?
              AND t.amount_cents = ?
              AND r.card_last4 IS NOT NULL
            """,
            (account_id, posted_date.isoformat(), amount_cents),
        ).fetchall()
        cross_rows = [
            r
            for r in raw_cross
            if not cards_match(r["receipt_card_last4"], account_card_last4)
        ]

    seen_ids: set[int] = set()
    candidates: list[sqlite3.Row] = []
    for r in (*primary_rows, *cross_rows):
        tid = int(r["id"])
        if tid not in seen_ids:
            seen_ids.add(tid)
            candidates.append(r)

    if not candidates:
        return None

    evaluations: list[MatchEvaluation] = []
    for local_tx in candidates:
        receipt = conn.execute(
            "SELECT * FROM receipts WHERE transaction_id = ?",
            (int(local_tx["id"]),),
        ).fetchone()
        ev = _score_candidate(
            bank_amount_cents=amount_cents,
            bank_currency=currency,
            bank_posted_date=posted_date,
            bank_merchant_norm=merchant_normalized,
            account_id=account_id,
            account_card_last4=account_card_last4,
            local_tx=local_tx,
            receipt=receipt,
        )
        # Keep candidate if it has actionable score or hard-block with non-trivial overlap
        same_date_and_amount = (
            ev.day_diff == 0 and abs(int(local_tx["amount_cents"])) == abs(amount_cents)
        )
        if ev.hard_blocked:
            if ev.score >= 40 or same_date_and_amount:
                evaluations.append(ev)
        elif ev.score >= 50:
            evaluations.append(ev)

    if not evaluations:
        return None

    # Sort best match first: unblocked auto-merge >=80 first, then highest score,
    # then same_account, then closest date, then lowest id (deterministic for twins)
    evaluations.sort(
        key=lambda e: (
            1 if (not e.hard_blocked and e.score >= 80) else 0,
            e.score,
            1 if e.same_account else 0,
            -e.day_diff,
            -e.candidate_tx_id,
        ),
        reverse=True,
    )
    return evaluations[0]


def find_reverse_bank_candidates(
    conn: sqlite3.Connection,
    account_id: int | None,
    occurred_date: date,
    amount_cents: int,
    merchant_raw: str,
    currency: str,
    receipt_tip_cents: int = 0,
    card_last4: str | None = None,
) -> list[DuplicateCandidate]:
    """Find cleared_bank transactions matching a local manual entry or receipt."""
    win_start = (occurred_date - timedelta(days=2)).isoformat()
    win_end = (occurred_date + timedelta(days=7)).isoformat()
    is_negative = 1 if amount_cents < 0 else 0
    local_norm = normalize_merchant(merchant_raw)
    local_abs = abs(amount_cents)
    local_cur = currency.upper()

    if account_id is not None:
        bank_rows = conn.execute(
            """
            SELECT t.*, a.card_last4 AS acc_card_last4, a.currency AS acc_currency
            FROM transactions t
            JOIN accounts a ON a.id = t.account_id
            WHERE t.reconciliation_status = 'cleared_bank'
              AND t.account_id = ?
              AND t.posted_date BETWEEN ? AND ?
              AND (CASE WHEN t.amount_cents < 0 THEN 1 ELSE 0 END) = ?
            """,
            (account_id, win_start, win_end, is_negative),
        ).fetchall()
    else:
        bank_rows = conn.execute(
            """
            SELECT t.*, a.card_last4 AS acc_card_last4, a.currency AS acc_currency
            FROM transactions t
            JOIN accounts a ON a.id = t.account_id
            WHERE t.reconciliation_status = 'cleared_bank'
              AND t.posted_date BETWEEN ? AND ?
              AND (CASE WHEN t.amount_cents < 0 THEN 1 ELSE 0 END) = ?
            """,
            (win_start, win_end, is_negative),
        ).fetchall()

    results: list[tuple[int, int, DuplicateCandidate]] = []
    for row in bank_rows:
        bank_abs = abs(int(row["amount_cents"]))
        bank_cur = str(row["acc_currency"]).upper()
        posted = date.fromisoformat(row["posted_date"])
        day_diff = abs((posted - occurred_date).days)
        sim = merchant_similarity(local_norm, row["merchant_normalized"])

        is_fx = local_cur != bank_cur
        is_exact = (not is_fx) and (bank_abs == local_abs)
        is_tip = (
            (not is_fx)
            and amount_cents < 0
            and bank_abs > local_abs
            and 4 * (bank_abs - local_abs) <= local_abs
            and receipt_tip_cents == 0
        )

        score = 0
        if is_fx:
            score += 30
        elif is_exact:
            score += 60
        elif is_tip:
            score += 30

        if day_diff == 0:
            score += 25
        elif day_diff <= 2:
            score += 18
        elif day_diff <= 5:
            score += 10
        elif day_diff <= 7:
            score += 4

        if sim >= 0.75:
            score += 20
        elif sim >= 0.50:
            score += 10

        variance_type: VarianceType = "none"
        if (
            card_last4 is not None
            and row["acc_card_last4"] is not None
            and not cards_match(card_last4, row["acc_card_last4"])
        ):
            variance_type = "wrong_account"
        elif is_fx:
            variance_type = "fx_variance"
        elif is_tip:
            variance_type = "tip_variance"
        elif not is_exact:
            variance_type = "amount_mismatch"
        elif score < 80:
            variance_type = "ambiguous_score"

        if score >= 50:
            results.append(
                (
                    score,
                    -day_diff,
                    DuplicateCandidate(
                        transaction_id=int(row["id"]),
                        account_id=int(row["account_id"]),
                        posted_date=posted,
                        amount_cents=int(row["amount_cents"]),
                        merchant_raw=row["merchant_raw"],
                        match_score=score,
                        variance_type=variance_type,
                    ),
                )
            )

    results.sort(key=lambda item: (item[0], item[1], -item[2].transaction_id), reverse=True)
    return [item[2] for item in results]


def merge_statement_into_local(
    conn: sqlite3.Connection,
    *,
    account_id: int,
    upload_id: int,
    external_tx_id: str,
    posted_date: date,
    bank_amount_cents: int,
    bank_merchant_raw: str,
    bank_currency: str,
    target_tx_id: int,
) -> int:
    """Merge a statement row into an unmatched_local transaction and record rollback audit."""
    local_tx = conn.execute(
        "SELECT * FROM transactions WHERE id = ?",
        (target_tx_id,),
    ).fetchone()
    assert local_tx is not None

    receipt = conn.execute(
        "SELECT * FROM receipts WHERE transaction_id = ?",
        (target_tx_id,),
    ).fetchone()

    has_line_items_row = conn.execute(
        "SELECT COUNT(*) AS cnt FROM transaction_line_items WHERE transaction_id = ?",
        (target_tx_id,),
    ).fetchone()
    has_line_items = has_line_items_row is not None and int(has_line_items_row["cnt"]) > 0

    local_amount_cents = int(local_tx["amount_cents"])
    prev_original_amount = local_tx["original_amount_cents"]
    prev_variance = int(local_tx["amount_variance_cents"])
    local_currency = (
        str(receipt["currency"]) if receipt is not None else str(local_tx["currency"])
    ).upper()
    is_fx = local_currency != bank_currency.upper()

    added_line_item_id: int | None = None
    new_original_amount = prev_original_amount
    new_variance = 0

    if receipt is not None:
        new_variance = abs(bank_amount_cents) - int(receipt["total_cents"])
    else:
        new_variance = abs(bank_amount_cents) - abs(local_amount_cents)

    if bank_amount_cents != local_amount_cents:
        new_original_amount = local_amount_cents

    # Maintain Global Invariant #2: SUM(line_items.total_cents) == ABS(transactions.amount_cents)
    if has_line_items and new_variance != 0:
        if new_variance > 0 and not is_fx:
            cur_li = conn.execute(
                """
                INSERT INTO transaction_line_items (
                    transaction_id, name, quantity, unit_price_cents, total_cents, item_type
                ) VALUES (?, ?, 1, ?, ?, 'tip')
                """,
                (target_tx_id, POST_RECEIPT_TIP_NAME, new_variance, new_variance),
            )
        else:
            cur_li = conn.execute(
                """
                INSERT INTO transaction_line_items (
                    transaction_id, name, quantity, unit_price_cents, total_cents, item_type
                ) VALUES (?, ?, 1, ?, ?, 'adjustment')
                """,
                (target_tx_id, SETTLEMENT_ADJUSTMENT_NAME, new_variance, new_variance),
            )
        added_line_item_id = int(cur_li.lastrowid) if cur_li.lastrowid is not None else None

    # Snapshot pre-merge state for 100% lossless rollback
    conn.execute(
        """
        INSERT INTO upload_merge_audit (
            upload_id, audit_kind, transaction_id,
            prev_amount_cents, prev_original_amount_cents, prev_amount_variance_cents,
            prev_bank_merchant_raw, prev_account_id, prev_tx_type, prev_related_tx_id,
            prev_reconciliation_status, added_line_item_id
        ) VALUES (?, 'local_merge', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            upload_id,
            target_tx_id,
            local_amount_cents,
            prev_original_amount,
            prev_variance,
            local_tx["bank_merchant_raw"],
            local_tx["account_id"],
            local_tx["tx_type"],
            local_tx["related_tx_id"],
            local_tx["reconciliation_status"],
            added_line_item_id,
        ),
    )

    conn.execute(
        """
        UPDATE transactions
        SET account_id = ?,
            upload_id = ?,
            external_tx_id = ?,
            posted_date = ?,
            bank_merchant_raw = ?,
            amount_cents = ?,
            original_amount_cents = ?,
            amount_variance_cents = ?,
            currency = ?,
            reconciliation_status = 'reconciled',
            updated_at = datetime('now')
        WHERE id = ?
        """,
        (
            account_id,
            upload_id,
            external_tx_id,
            posted_date.isoformat(),
            bank_merchant_raw,
            bank_amount_cents,
            new_original_amount,
            new_variance,
            bank_currency.upper(),
            target_tx_id,
        ),
    )
    return target_tx_id


def reasons_to_json(reasons: list[str]) -> str:
    return json.dumps(reasons)
