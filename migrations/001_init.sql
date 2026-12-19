PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;

-- 1. Bank, card, and cash accounts
CREATE TABLE accounts (
    id              INTEGER PRIMARY KEY,
    name            TEXT NOT NULL UNIQUE,
    institution     TEXT NOT NULL CHECK (institution IN ('cibc', 'amex', 'cash', 'other')),
    account_type    TEXT NOT NULL CHECK (account_type IN ('chequing', 'credit', 'cash')),
    card_last4      TEXT CHECK (
                        card_last4 IS NULL OR (
                            length(card_last4) = 4 AND card_last4 GLOB '[0-9][0-9][0-9][0-9]'
                        )
                    ),
    currency        TEXT NOT NULL DEFAULT 'CAD' CHECK (length(currency) = 3),
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 2. Weekly statement upload audit log
CREATE TABLE statement_uploads (
    id                  INTEGER PRIMARY KEY,
    account_id          INTEGER NOT NULL REFERENCES accounts(id),
    filename            TEXT NOT NULL,
    file_format         TEXT NOT NULL CHECK (file_format IN ('csv', 'ofx', 'qfx')),
    file_sha256         TEXT NOT NULL CHECK (length(file_sha256) = 64),
    storage_path        TEXT NOT NULL,
    uploaded_at         TEXT NOT NULL DEFAULT (datetime('now')),
    statement_min_date  TEXT CHECK (statement_min_date IS NULL OR statement_min_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    statement_max_date  TEXT CHECK (statement_max_date IS NULL OR statement_max_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    rows_total          INTEGER NOT NULL DEFAULT 0 CHECK (rows_total >= 0),
    rows_inserted       INTEGER NOT NULL DEFAULT 0 CHECK (rows_inserted >= 0),
    rows_merged         INTEGER NOT NULL DEFAULT 0 CHECK (rows_merged >= 0),
    rows_queued         INTEGER NOT NULL DEFAULT 0 CHECK (rows_queued >= 0),
    rows_skipped        INTEGER NOT NULL DEFAULT 0 CHECK (rows_skipped >= 0),
    UNIQUE(account_id, file_sha256),
    CHECK (rows_total = rows_inserted + rows_merged + rows_queued + rows_skipped)
);

-- 3. Unified transaction ledger
CREATE TABLE transactions (
    id                      INTEGER PRIMARY KEY,
    account_id              INTEGER REFERENCES accounts(id),
    upload_id               INTEGER REFERENCES statement_uploads(id),
    external_tx_id          TEXT,

    -- Signed integer cents: expense < 0; refund/income > 0; transfer != 0
    amount_cents            INTEGER NOT NULL,
    original_amount_cents   INTEGER,
    amount_variance_cents   INTEGER NOT NULL DEFAULT 0,
    currency                TEXT NOT NULL DEFAULT 'CAD' CHECK (length(currency) = 3),

    tx_type                 TEXT NOT NULL DEFAULT 'expense'
                                CHECK (tx_type IN ('expense', 'refund', 'income', 'transfer')),
    related_tx_id           INTEGER REFERENCES transactions(id) ON DELETE SET NULL,

    merchant_raw            TEXT NOT NULL CHECK (length(trim(merchant_raw)) > 0),
    bank_merchant_raw       TEXT,
    merchant_normalized     TEXT NOT NULL CHECK (length(trim(merchant_normalized)) > 0),
    category                TEXT,

    -- Dates & 28th-to-27th cycle tagging
    occurred_date           TEXT CHECK (occurred_date IS NULL OR occurred_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    posted_date             TEXT CHECK (posted_date IS NULL OR posted_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    effective_date          TEXT GENERATED ALWAYS AS (COALESCE(occurred_date, posted_date)) STORED,
    cycle_key               TEXT NOT NULL CHECK (cycle_key GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
    cycle_key_locked        INTEGER NOT NULL DEFAULT 0 CHECK (cycle_key_locked IN (0, 1)),

    source                  TEXT NOT NULL CHECK (source IN ('manual', 'receipt_ocr', 'statement_upload')),
    reconciliation_status   TEXT NOT NULL CHECK (reconciliation_status IN (
                                'unmatched_local',  -- Manual/receipt awaiting bank statement
                                'cleared_bank',     -- From statement, no prior local entry
                                'reconciled',       -- Merged local + statement truth
                                'manual_final',     -- Cash or confirmed non-bank entry (exempt from stale check)
                                'voided'            -- Cancelled/dropped pending hold (excluded from rollups)
                            )),

    notes                   TEXT,
    created_at              TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at              TEXT NOT NULL DEFAULT (datetime('now')),

    UNIQUE(account_id, external_tx_id),
    CHECK (related_tx_id IS NULL OR related_tx_id != id),
    CHECK (occurred_date IS NOT NULL OR posted_date IS NOT NULL),

    -- Sign convention enforced at DB level
    CHECK (
        (tx_type = 'expense'  AND amount_cents < 0) OR
        (tx_type IN ('refund', 'income') AND amount_cents > 0) OR
        (tx_type = 'transfer' AND amount_cents != 0)
    ),

    -- State-machine column coupling enforced at DB level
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

-- 4. Immutable extracted receipt facts
CREATE TABLE receipts (
    id                      INTEGER PRIMARY KEY,
    transaction_id          INTEGER UNIQUE REFERENCES transactions(id) ON DELETE SET NULL,
    image_path              TEXT NOT NULL,
    image_sha256            TEXT NOT NULL UNIQUE CHECK (length(image_sha256) = 64),

    merchant_name           TEXT NOT NULL CHECK (length(trim(merchant_name)) > 0),
    receipt_date            TEXT NOT NULL CHECK (receipt_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    card_last4              TEXT CHECK (
                                card_last4 IS NULL OR (
                                    length(card_last4) = 4 AND card_last4 GLOB '[0-9][0-9][0-9][0-9]'
                                )
                            ),
    currency                TEXT NOT NULL DEFAULT 'CAD' CHECK (length(currency) = 3),

    -- Printed receipt amounts (non-negative integers; math invariant enforced strictly)
    subtotal_cents          INTEGER NOT NULL CHECK (subtotal_cents >= 0),
    discount_cents          INTEGER NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
    tax_cents               INTEGER NOT NULL DEFAULT 0 CHECK (tax_cents >= 0),
    tip_cents               INTEGER NOT NULL DEFAULT 0 CHECK (tip_cents >= 0),
    total_cents             INTEGER NOT NULL CHECK (total_cents > 0),

    raw_ocr_json            TEXT NOT NULL,
    created_at              TEXT NOT NULL DEFAULT (datetime('now')),

    CHECK ((subtotal_cents - discount_cents + tax_cents + tip_cents) = total_cents)
);

-- 5. Granular receipt items (SUM(total_cents) must equal ABS(transactions.amount_cents))
CREATE TABLE transaction_line_items (
    id                  INTEGER PRIMARY KEY,
    transaction_id      INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
    name                TEXT NOT NULL CHECK (length(trim(name)) > 0),
    quantity            REAL NOT NULL DEFAULT 1 CHECK (quantity > 0),
    unit_price_cents    INTEGER NOT NULL,
    total_cents         INTEGER NOT NULL,
    item_type           TEXT NOT NULL DEFAULT 'item'
                            CHECK (item_type IN ('item', 'tax', 'tip', 'discount', 'adjustment')),
    CHECK (
        (item_type IN ('item', 'tax', 'tip') AND total_cents >= 0) OR
        (item_type = 'discount' AND total_cents <= 0) OR
        (item_type = 'adjustment')
    )
);

-- 6. Staging queue for ambiguous matches & blocked mismatches
CREATE TABLE reconciliation_queue (
    id                      INTEGER PRIMARY KEY,
    upload_id               INTEGER NOT NULL REFERENCES statement_uploads(id) ON DELETE CASCADE,
    account_id              INTEGER NOT NULL REFERENCES accounts(id),
    external_tx_id          TEXT NOT NULL,
    posted_date             TEXT NOT NULL CHECK (posted_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    amount_cents            INTEGER NOT NULL CHECK (amount_cents != 0),
    merchant_raw            TEXT NOT NULL,
    merchant_normalized     TEXT NOT NULL,
    candidate_tx_id         INTEGER REFERENCES transactions(id) ON DELETE SET NULL,
    match_score             INTEGER NOT NULL CHECK (match_score BETWEEN 0 AND 105),
    variance_type           TEXT NOT NULL CHECK (variance_type IN (
                                'none', 'tip_variance', 'fx_variance',
                                'amount_mismatch', 'wrong_account', 'ambiguous_score'
                            )),
    match_reasons_json      TEXT NOT NULL,
    status                  TEXT NOT NULL DEFAULT 'pending'
                                CHECK (status IN ('pending', 'merged', 'inserted_separate')),
    resolved_tx_id          INTEGER REFERENCES transactions(id) ON DELETE SET NULL,
    created_at              TEXT NOT NULL DEFAULT (datetime('now')),
    resolved_at             TEXT,
    UNIQUE(account_id, external_tx_id)
);

-- 7. Snapshot table guaranteeing 100% lossless statement rollback
CREATE TABLE upload_merge_audit (
    id                          INTEGER PRIMARY KEY,
    upload_id                   INTEGER NOT NULL REFERENCES statement_uploads(id) ON DELETE CASCADE,
    audit_kind                  TEXT NOT NULL CHECK (audit_kind IN ('local_merge', 'cross_account_pair')),
    transaction_id              INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
    prev_amount_cents           INTEGER NOT NULL,
    prev_original_amount_cents  INTEGER,
    prev_amount_variance_cents  INTEGER NOT NULL DEFAULT 0,
    prev_bank_merchant_raw      TEXT,
    prev_account_id             INTEGER,
    prev_tx_type                TEXT NOT NULL CHECK (prev_tx_type IN ('expense', 'refund', 'income', 'transfer')),
    prev_related_tx_id          INTEGER,
    prev_reconciliation_status  TEXT NOT NULL CHECK (prev_reconciliation_status IN (
                                    'unmatched_local', 'cleared_bank', 'reconciled', 'manual_final', 'voided'
                                )),
    added_line_item_id          INTEGER REFERENCES transaction_line_items(id) ON DELETE SET NULL,
    created_at                  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Indexes
CREATE INDEX idx_tx_reconcile_lookup
    ON transactions(account_id, reconciliation_status, occurred_date);
CREATE INDEX idx_tx_reverse_lookup
    ON transactions(account_id, reconciliation_status, posted_date);
CREATE INDEX idx_tx_cycle_rollup
    ON transactions(cycle_key, tx_type, reconciliation_status);
CREATE INDEX idx_tx_related
    ON transactions(related_tx_id);
CREATE INDEX idx_queue_pending
    ON reconciliation_queue(status, upload_id);
CREATE INDEX idx_queue_candidate
    ON reconciliation_queue(candidate_tx_id, status);
