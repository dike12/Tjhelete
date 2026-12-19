-- Additive Migration 003: Allow 4- or 5-digit card_last4 on accounts and receipts (e.g. Amex last 5 digits)
-- Executed with PRAGMA foreign_keys = OFF; followed by PRAGMA foreign_key_check; and PRAGMA foreign_keys = ON;

BEGIN IMMEDIATE;

-- 1. Rebuild accounts allowing 4 or 5 digits for card_last4
CREATE TABLE accounts_v3 (
    id              INTEGER PRIMARY KEY,
    name            TEXT NOT NULL UNIQUE,
    institution     TEXT NOT NULL CHECK (institution IN ('cibc', 'amex', 'cash', 'other')),
    account_type    TEXT NOT NULL CHECK (account_type IN ('chequing', 'savings', 'credit', 'cash')),
    account_scope   TEXT NOT NULL DEFAULT 'on_budget' CHECK (account_scope IN ('on_budget', 'tracking')),
    card_last4      TEXT CHECK (
                        card_last4 IS NULL OR (
                            (length(card_last4) = 4 AND card_last4 GLOB '[0-9][0-9][0-9][0-9]') OR
                            (length(card_last4) = 5 AND card_last4 GLOB '[0-9][0-9][0-9][0-9][0-9]')
                        )
                    ),
    currency        TEXT NOT NULL DEFAULT 'CAD' CHECK (length(currency) = 3),
    cutover_date    TEXT CHECK (
                        cutover_date IS NULL OR cutover_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
                    ),
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO accounts_v3 (id, name, institution, account_type, account_scope, card_last4, currency, cutover_date, created_at)
SELECT id, name, institution, account_type, account_scope, card_last4, currency, cutover_date, created_at
FROM accounts;

DROP TABLE accounts;
ALTER TABLE accounts_v3 RENAME TO accounts;

-- 2. Rebuild receipts allowing 4 or 5 digits for card_last4
CREATE TABLE receipts_v3 (
    id                      INTEGER PRIMARY KEY,
    transaction_id          INTEGER UNIQUE REFERENCES transactions(id) ON DELETE SET NULL,
    image_path              TEXT NOT NULL,
    image_sha256            TEXT NOT NULL UNIQUE CHECK (length(image_sha256) = 64),

    merchant_name           TEXT NOT NULL CHECK (length(trim(merchant_name)) > 0),
    receipt_date            TEXT NOT NULL CHECK (receipt_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    card_last4              TEXT CHECK (
                                card_last4 IS NULL OR (
                                    (length(card_last4) = 4 AND card_last4 GLOB '[0-9][0-9][0-9][0-9]') OR
                                    (length(card_last4) = 5 AND card_last4 GLOB '[0-9][0-9][0-9][0-9][0-9]')
                                )
                            ),
    currency                TEXT NOT NULL DEFAULT 'CAD' CHECK (length(currency) = 3),

    subtotal_cents          INTEGER NOT NULL CHECK (subtotal_cents >= 0),
    discount_cents          INTEGER NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
    tax_cents               INTEGER NOT NULL DEFAULT 0 CHECK (tax_cents >= 0),
    tip_cents               INTEGER NOT NULL DEFAULT 0 CHECK (tip_cents >= 0),
    total_cents             INTEGER NOT NULL CHECK (total_cents > 0),

    raw_ocr_json            TEXT NOT NULL,
    created_at              TEXT NOT NULL DEFAULT (datetime('now')),

    CHECK ((subtotal_cents - discount_cents + tax_cents + tip_cents) = total_cents)
);

INSERT INTO receipts_v3 (
    id, transaction_id, image_path, image_sha256, merchant_name, receipt_date,
    card_last4, currency, subtotal_cents, discount_cents, tax_cents, tip_cents,
    total_cents, raw_ocr_json, created_at
)
SELECT
    id, transaction_id, image_path, image_sha256, merchant_name, receipt_date,
    card_last4, currency, subtotal_cents, discount_cents, tax_cents, tip_cents,
    total_cents, raw_ocr_json, created_at
FROM receipts;

DROP TABLE receipts;
ALTER TABLE receipts_v3 RENAME TO receipts;

COMMIT;
