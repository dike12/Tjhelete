-- Additive Migration 004: Add 'scotia' and 'td' to accounts.institution CHECK constraint
-- Executed with PRAGMA foreign_keys = OFF; followed by PRAGMA foreign_key_check; and PRAGMA foreign_keys = ON;

BEGIN IMMEDIATE;

CREATE TABLE accounts_v4 (
    id              INTEGER PRIMARY KEY,
    name            TEXT NOT NULL UNIQUE,
    institution     TEXT NOT NULL CHECK (institution IN ('cibc', 'amex', 'scotia', 'td', 'cash', 'other')),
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

INSERT INTO accounts_v4 (id, name, institution, account_type, account_scope, card_last4, currency, cutover_date, created_at)
SELECT id, name, institution, account_type, account_scope, card_last4, currency, cutover_date, created_at
FROM accounts;

DROP TABLE accounts;
ALTER TABLE accounts_v4 RENAME TO accounts;

COMMIT;
