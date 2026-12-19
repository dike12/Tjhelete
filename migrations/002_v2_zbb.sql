-- V2 Migration: Opening Balances, Cutover Date, ZBB Envelopes, Splits, Annual Plan & Payee Rules
-- Executed with PRAGMA foreign_keys = OFF; followed by PRAGMA foreign_key_check; and PRAGMA foreign_keys = ON;

BEGIN IMMEDIATE;

-- ============================================================================
-- 1. Rebuild accounts to add 'savings' account_type, account_scope, cutover_date
-- ============================================================================
CREATE TABLE accounts_v2 (
    id              INTEGER PRIMARY KEY,
    name            TEXT NOT NULL UNIQUE,
    institution     TEXT NOT NULL CHECK (institution IN ('cibc', 'amex', 'cash', 'other')),
    account_type    TEXT NOT NULL CHECK (account_type IN ('chequing', 'savings', 'credit', 'cash')),
    account_scope   TEXT NOT NULL DEFAULT 'on_budget' CHECK (account_scope IN ('on_budget', 'tracking')),
    card_last4      TEXT CHECK (
                        card_last4 IS NULL OR (
                            length(card_last4) = 4 AND card_last4 GLOB '[0-9][0-9][0-9][0-9]'
                        )
                    ),
    currency        TEXT NOT NULL DEFAULT 'CAD' CHECK (length(currency) = 3),
    cutover_date    TEXT CHECK (
                        cutover_date IS NULL OR cutover_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
                    ),
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO accounts_v2 (id, name, institution, account_type, account_scope, card_last4, currency, cutover_date, created_at)
SELECT id, name, institution, account_type, 'on_budget', card_last4, currency, NULL, created_at
FROM accounts;

DROP TABLE accounts;
ALTER TABLE accounts_v2 RENAME TO accounts;

-- ============================================================================
-- 2. Category Groups, Categories & Income Streams
-- ============================================================================
CREATE TABLE category_groups (
    id              INTEGER PRIMARY KEY,
    name            TEXT NOT NULL UNIQUE CHECK (length(trim(name)) > 0),
    plan_section    TEXT NOT NULL CHECK (plan_section IN ('expenses', 'savings')),
    sort_order      INTEGER NOT NULL DEFAULT 0,
    archived        INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE categories (
    id              INTEGER PRIMARY KEY,
    group_id        INTEGER NOT NULL REFERENCES category_groups(id),
    name            TEXT NOT NULL UNIQUE CHECK (length(trim(name)) > 0),
    rollover_policy TEXT NOT NULL DEFAULT 'sweep' CHECK (rollover_policy IN ('accumulate', 'sweep')),
    target_type     TEXT NOT NULL DEFAULT 'none' CHECK (target_type IN ('none', 'refill', 'fixed', 'by_date')),
    target_cents    INTEGER NOT NULL DEFAULT 0 CHECK (target_cents >= 0),
    target_date     TEXT CHECK (
                        target_date IS NULL OR target_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
                    ),
    sort_order      INTEGER NOT NULL DEFAULT 0,
    archived        INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    CHECK (
        (target_type = 'none' AND target_cents = 0 AND target_date IS NULL) OR
        (target_type IN ('refill', 'fixed') AND target_cents >= 0 AND target_date IS NULL) OR
        (target_type = 'by_date' AND target_cents > 0 AND target_date IS NOT NULL)
    )
);

CREATE TABLE income_streams (
    id              INTEGER PRIMARY KEY,
    name            TEXT NOT NULL UNIQUE CHECK (length(trim(name)) > 0),
    sort_order      INTEGER NOT NULL DEFAULT 0,
    archived        INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ============================================================================
-- 3. Rebuild transactions to allow 'opening_balance' tx_type and add category_id
-- ============================================================================
CREATE TABLE transactions_v2 (
    id                      INTEGER PRIMARY KEY,
    account_id              INTEGER REFERENCES accounts(id),
    upload_id               INTEGER REFERENCES statement_uploads(id),
    external_tx_id          TEXT,

    amount_cents            INTEGER NOT NULL,
    original_amount_cents   INTEGER,
    amount_variance_cents   INTEGER NOT NULL DEFAULT 0,
    currency                TEXT NOT NULL DEFAULT 'CAD' CHECK (length(currency) = 3),

    tx_type                 TEXT NOT NULL DEFAULT 'expense'
                                CHECK (tx_type IN ('expense', 'refund', 'income', 'transfer', 'opening_balance')),
    related_tx_id           INTEGER REFERENCES transactions_v2(id) ON DELETE SET NULL,

    merchant_raw            TEXT NOT NULL CHECK (length(trim(merchant_raw)) > 0),
    bank_merchant_raw       TEXT,
    merchant_normalized     TEXT NOT NULL CHECK (length(trim(merchant_normalized)) > 0),
    category                TEXT,
    category_id             INTEGER REFERENCES categories(id) ON DELETE SET NULL,

    occurred_date           TEXT CHECK (occurred_date IS NULL OR occurred_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    posted_date             TEXT CHECK (posted_date IS NULL OR posted_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    effective_date          TEXT GENERATED ALWAYS AS (COALESCE(occurred_date, posted_date)) STORED,
    cycle_key               TEXT NOT NULL CHECK (cycle_key GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
    cycle_key_locked        INTEGER NOT NULL DEFAULT 0 CHECK (cycle_key_locked IN (0, 1)),

    source                  TEXT NOT NULL CHECK (source IN ('manual', 'receipt_ocr', 'statement_upload')),
    reconciliation_status   TEXT NOT NULL CHECK (reconciliation_status IN (
                                'unmatched_local',
                                'cleared_bank',
                                'reconciled',
                                'manual_final',
                                'voided'
                            )),

    notes                   TEXT,
    created_at              TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at              TEXT NOT NULL DEFAULT (datetime('now')),

    UNIQUE(account_id, external_tx_id),
    CHECK (related_tx_id IS NULL OR related_tx_id != id),
    CHECK (occurred_date IS NOT NULL OR posted_date IS NOT NULL),

    CHECK (
        (tx_type = 'expense'  AND amount_cents < 0) OR
        (tx_type IN ('refund', 'income') AND amount_cents > 0) OR
        (tx_type IN ('transfer', 'opening_balance') AND amount_cents != 0)
    ),

    CHECK (
        (tx_type != 'opening_balance') OR
        (account_id IS NOT NULL AND source = 'manual' AND reconciliation_status IN ('manual_final', 'voided'))
    ),

    CHECK (
        (reconciliation_status IN ('unmatched_local', 'manual_final', 'voided')
            AND occurred_date IS NOT NULL
            AND posted_date IS NULL
            AND external_tx_id IS NULL
            AND upload_id IS NULL)
        OR
        (reconciliation_status = 'cleared_bank'
            AND account_id IS NOT NULL
            AND posted_date IS NOT NULL
            AND external_tx_id IS NOT NULL
            AND upload_id IS NOT NULL)
        OR
        (reconciliation_status = 'reconciled'
            AND account_id IS NOT NULL
            AND occurred_date IS NOT NULL
            AND posted_date IS NOT NULL
            AND external_tx_id IS NOT NULL
            AND upload_id IS NOT NULL)
    )
);

INSERT INTO transactions_v2 (
    id, account_id, upload_id, external_tx_id, amount_cents, original_amount_cents,
    amount_variance_cents, currency, tx_type, related_tx_id, merchant_raw,
    bank_merchant_raw, merchant_normalized, category, category_id, occurred_date,
    posted_date, cycle_key, cycle_key_locked, source, reconciliation_status,
    notes, created_at, updated_at
)
SELECT
    id, account_id, upload_id, external_tx_id, amount_cents, original_amount_cents,
    amount_variance_cents, currency, tx_type, related_tx_id, merchant_raw,
    bank_merchant_raw, merchant_normalized, category, NULL, occurred_date,
    posted_date, cycle_key, cycle_key_locked, source, reconciliation_status,
    notes, created_at, updated_at
FROM transactions;

DROP TABLE transactions;
ALTER TABLE transactions_v2 RENAME TO transactions;

-- Recreate V1 indexes + new V2 indexes on transactions
CREATE INDEX idx_tx_reconcile_lookup
    ON transactions(account_id, reconciliation_status, occurred_date);
CREATE INDEX idx_tx_reverse_lookup
    ON transactions(account_id, reconciliation_status, posted_date);
CREATE INDEX idx_tx_cycle_rollup
    ON transactions(cycle_key, tx_type, reconciliation_status);
CREATE INDEX idx_tx_related
    ON transactions(related_tx_id);
CREATE INDEX idx_tx_category_cycle
    ON transactions(category_id, cycle_key);
CREATE UNIQUE INDEX idx_tx_one_opening_balance_per_account
    ON transactions(account_id)
    WHERE tx_type = 'opening_balance' AND reconciliation_status != 'voided';

-- ============================================================================
-- 4. Multi-Category Transaction Splits
-- ============================================================================
CREATE TABLE transaction_splits (
    id              INTEGER PRIMARY KEY,
    transaction_id  INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
    category_id     INTEGER NOT NULL REFERENCES categories(id),
    amount_cents    INTEGER NOT NULL CHECK (amount_cents != 0),
    notes           TEXT,
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_splits_tx ON transaction_splits(transaction_id);
CREATE INDEX idx_splits_cat ON transaction_splits(category_id);

-- ============================================================================
-- 5. ZBB Cycle Allocations, Card Reserve Allocations, Events & Closeouts
-- ============================================================================
CREATE TABLE cycle_allocations (
    id              INTEGER PRIMARY KEY,
    cycle_key       TEXT NOT NULL CHECK (cycle_key GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
    category_id     INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
    assigned_cents  INTEGER NOT NULL DEFAULT 0,
    updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(cycle_key, category_id)
);

CREATE TABLE card_reserve_allocations (
    id              INTEGER PRIMARY KEY,
    cycle_key       TEXT NOT NULL CHECK (cycle_key GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
    account_id      INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    assigned_cents  INTEGER NOT NULL DEFAULT 0,
    updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(cycle_key, account_id)
);

CREATE TABLE allocation_events (
    id                  INTEGER PRIMARY KEY,
    cycle_key           TEXT NOT NULL CHECK (cycle_key GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
    event_type          TEXT NOT NULL CHECK (event_type IN (
                            'inline_assign', 'move', 'fund_from_plan',
                            'autofund_underfunded', 'copy_last_cycle',
                            'closeout_sweep', 'card_reserve_assign', 'clear'
                        )),
    from_category_id    INTEGER REFERENCES categories(id) ON DELETE SET NULL,
    to_category_id      INTEGER REFERENCES categories(id) ON DELETE SET NULL,
    account_id          INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
    amount_cents        INTEGER NOT NULL,
    detail              TEXT NOT NULL,
    created_at          TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_alloc_events_cycle ON allocation_events(cycle_key, id DESC);

CREATE TABLE cycle_closeouts (
    cycle_key       TEXT PRIMARY KEY CHECK (cycle_key GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
    closed_at       TEXT NOT NULL DEFAULT (datetime('now')),
    notes           TEXT
);

-- ============================================================================
-- 6. 12-Cycle Annual Plan (Forecast Blueprint — Isolated from Ledger Math)
-- ============================================================================
CREATE TABLE cycle_plans (
    id              INTEGER PRIMARY KEY,
    cycle_key       TEXT NOT NULL CHECK (cycle_key GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
    category_id     INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
    planned_cents   INTEGER NOT NULL DEFAULT 0 CHECK (planned_cents >= 0),
    updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(cycle_key, category_id)
);

CREATE TABLE income_plans (
    id                  INTEGER PRIMARY KEY,
    cycle_key           TEXT NOT NULL CHECK (cycle_key GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
    income_stream_id    INTEGER NOT NULL REFERENCES income_streams(id) ON DELETE CASCADE,
    planned_cents       INTEGER NOT NULL DEFAULT 0 CHECK (planned_cents >= 0),
    updated_at          TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(cycle_key, income_stream_id)
);

-- ============================================================================
-- 7. Deterministic Payee Auto-Categorization Rules
-- ============================================================================
CREATE TABLE payee_rules (
    id              INTEGER PRIMARY KEY,
    match_type      TEXT NOT NULL CHECK (match_type IN ('exact', 'prefix', 'contains')),
    pattern         TEXT NOT NULL CHECK (length(trim(pattern)) > 0),
    category_id     INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
    priority        INTEGER NOT NULL DEFAULT 100,
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(match_type, pattern)
);

COMMIT;
