# Tjhelete Application Schema Reference

This document is the authoritative schema reference for **Tjhelete** (Personal Transaction Ledger & Reconciliation Engine). It covers the locked SQLite database schema (`migrations/001_init.sql`), state-machine and accounting invariants, API contracts (`app/schemas.py` and `frontend/src/api/types.ts`), and content-addressed filesystem storage layout.

---

## 1. Architecture & Core Design Principles

| Concern | Specification |
| :--- | :--- |
| **Database Engine** | SQLite 3 with `PRAGMA foreign_keys = ON`, `PRAGMA journal_mode = WAL`, `PRAGMA busy_timeout = 5000` |
| **Write Isolation** | Explicit `BEGIN IMMEDIATE ... COMMIT` transactions for multi-step mutations (statement ingestion, rollback, queue merge/insert, receipt confirmation) |
| **Monetary Representation** | Exact signed integer cents (`INTEGER`) everywhere; parsed via `decimal.Decimal` (never floating-point) |
| **Billing Cycle** | 28th-to-27th inclusive window (`cycle_key` `YYYY-MM` = prior month 28th through named month 27th) |
| **API Validation** | Pydantic v2 (`ConfigDict(extra="forbid")`) in `app/schemas.py`, mirrored 1:1 in TypeScript (`frontend/src/api/types.ts`) |
| **File Storage** | Content-addressed local storage under `DATA_DIR` (`./data/` or `/data` in Podman) keyed by SHA-256 |

---

## 2. Entity-Relationship Diagram

```mermaid
erDiagram
    accounts ||--o{ statement_uploads : "has uploads"
    accounts ||--o{ transactions : "owns (nullable for unassigned local)"
    accounts ||--o{ reconciliation_queue : "stages bank rows for"

    statement_uploads ||--o{ transactions : "imports / merges"
    statement_uploads ||--o{ reconciliation_queue : "stages (CASCADE)"
    statement_uploads ||--o{ upload_merge_audit : "snapshots (CASCADE)"

    transactions ||--o| receipts : "attached receipt (1:0..1, SET NULL)"
    transactions ||--o{ transaction_line_items : "itemized lines (CASCADE)"
    transactions ||--o{ transactions : "related_tx_id (refund / transfer pair, SET NULL)"
    transactions ||--o{ reconciliation_queue : "candidate_tx_id / resolved_tx_id (SET NULL)"
    transactions ||--o{ upload_merge_audit : "reverts on rollback (CASCADE)"

    transaction_line_items ||--o{ upload_merge_audit : "added_line_item_id (SET NULL)"

    accounts {
        INTEGER id PK
        TEXT name UK
        TEXT institution
        TEXT account_type
        TEXT card_last4
        TEXT currency
        TEXT created_at
    }

    statement_uploads {
        INTEGER id PK
        INTEGER account_id FK
        TEXT filename
        TEXT file_format
        TEXT file_sha256
        TEXT storage_path
        TEXT uploaded_at
        TEXT statement_min_date
        TEXT statement_max_date
        INTEGER rows_total
        INTEGER rows_inserted
        INTEGER rows_merged
        INTEGER rows_queued
        INTEGER rows_skipped
    }

    transactions {
        INTEGER id PK
        INTEGER account_id FK
        INTEGER upload_id FK
        TEXT external_tx_id
        INTEGER amount_cents
        INTEGER original_amount_cents
        INTEGER amount_variance_cents
        TEXT currency
        TEXT tx_type
        INTEGER related_tx_id FK
        TEXT merchant_raw
        TEXT bank_merchant_raw
        TEXT merchant_normalized
        TEXT category
        TEXT occurred_date
        TEXT posted_date
        TEXT effective_date "GENERATED STORED"
        TEXT cycle_key
        INTEGER cycle_key_locked
        TEXT source
        TEXT reconciliation_status
        TEXT notes
        TEXT created_at
        TEXT updated_at
    }

    receipts {
        INTEGER id PK
        INTEGER transaction_id FK "UNIQUE"
        TEXT image_path
        TEXT image_sha256 UK
        TEXT merchant_name
        TEXT receipt_date
        TEXT card_last4
        TEXT currency
        INTEGER subtotal_cents
        INTEGER discount_cents
        INTEGER tax_cents
        INTEGER tip_cents
        INTEGER total_cents
        TEXT raw_ocr_json
        TEXT created_at
    }

    transaction_line_items {
        INTEGER id PK
        INTEGER transaction_id FK
        TEXT name
        REAL quantity
        INTEGER unit_price_cents
        INTEGER total_cents
        TEXT item_type
    }

    reconciliation_queue {
        INTEGER id PK
        INTEGER upload_id FK
        INTEGER account_id FK
        TEXT external_tx_id
        TEXT posted_date
        INTEGER amount_cents
        TEXT merchant_raw
        TEXT merchant_normalized
        INTEGER candidate_tx_id FK
        INTEGER match_score
        TEXT variance_type
        TEXT match_reasons_json
        TEXT status
        INTEGER resolved_tx_id FK
        TEXT created_at
        TEXT resolved_at
    }

    upload_merge_audit {
        INTEGER id PK
        INTEGER upload_id FK
        TEXT audit_kind
        INTEGER transaction_id FK
        INTEGER prev_amount_cents
        INTEGER prev_original_amount_cents
        INTEGER prev_amount_variance_cents
        TEXT prev_bank_merchant_raw
        INTEGER prev_account_id
        TEXT prev_tx_type
        INTEGER prev_related_tx_id
        TEXT prev_reconciliation_status
        INTEGER added_line_item_id FK
        TEXT created_at
    }
```

---

## 3. SQLite Database Schema (`migrations/001_init.sql`)

### 3.1 `accounts`

Stores bank accounts, credit cards, and cash wallets.

| Column | Type | Nullable | Default | Constraints & Notes |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `INTEGER` | No | Auto | `PRIMARY KEY` |
| `name` | `TEXT` | No | — | `UNIQUE` display name (e.g., `Amex Cobalt`, `CIBC Chequing`) |
| `institution` | `TEXT` | No | — | `CHECK (institution IN ('cibc', 'amex', 'cash', 'other'))` — drives CSV/OFX parser selection |
| `account_type` | `TEXT` | No | — | `CHECK (account_type IN ('chequing', 'credit', 'cash'))` — affects transfer pairing & positive-credit defaults |
| `card_last4` | `TEXT` | Yes | `NULL` | `NULL` or exactly 4 digits (`GLOB '[0-9][0-9][0-9][0-9]'`) — used for receipt auto-assignment & wrong-card blocking |
| `currency` | `TEXT` | No | `'CAD'` | 3-character ISO code (`length(currency) = 3`) |
| `created_at` | `TEXT` | No | `datetime('now')` | UTC timestamp |

---

### 3.2 `statement_uploads`

Immutable audit log of uploaded CSV/OFX/QFX files. Deleting a row cascades its `upload_merge_audit` and `reconciliation_queue` entries as part of lossless statement rollback.

| Column | Type | Nullable | Default | Constraints & Notes |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `INTEGER` | No | Auto | `PRIMARY KEY` |
| `account_id` | `INTEGER` | No | — | `REFERENCES accounts(id)` |
| `filename` | `TEXT` | No | — | Original uploaded filename |
| `file_format` | `TEXT` | No | — | `CHECK (file_format IN ('csv', 'ofx', 'qfx'))` |
| `file_sha256` | `TEXT` | No | — | `length(file_sha256) = 64` (hex SHA-256 of raw file bytes) |
| `storage_path` | `TEXT` | No | — | Path to archived raw file on disk (`data/statements/{sha256}.{ext}`) |
| `uploaded_at` | `TEXT` | No | `datetime('now')` | UTC timestamp |
| `statement_min_date` | `TEXT` | Yes | `NULL` | `YYYY-MM-DD`; earliest `posted_date` in file |
| `statement_max_date` | `TEXT` | Yes | `NULL` | `YYYY-MM-DD`; latest `posted_date` in file (used for coverage & `recommended_export_start_date = max - 7d`) |
| `rows_total` | `INTEGER` | No | `0` | `>= 0` |
| `rows_inserted` | `INTEGER` | No | `0` | `>= 0` (net-new `cleared_bank` rows) |
| `rows_merged` | `INTEGER` | No | `0` | `>= 0` (auto-merged into `unmatched_local` rows) |
| `rows_queued` | `INTEGER` | No | `0` | `>= 0` (staged into `reconciliation_queue`) |
| `rows_skipped` | `INTEGER` | No | `0` | `>= 0` (already present by `(account_id, external_tx_id)`) |

**Table Constraints:**
- `UNIQUE(account_id, file_sha256)` — prevents duplicate uploads of the exact same statement file per account (`409 Conflict`).
- `CHECK (rows_total = rows_inserted + rows_merged + rows_queued + rows_skipped)` — strict row accounting.

---

### 3.3 `transactions`

Unified ledger combining manual entries, OCR receipt entries, and bank statement settlements.

| Column | Type | Nullable | Default | Constraints & Notes |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `INTEGER` | No | Auto | `PRIMARY KEY` |
| `account_id` | `INTEGER` | Yes | `NULL` | `REFERENCES accounts(id)` (`NULL` allowed for unassigned local receipts/manual rows) |
| `upload_id` | `INTEGER` | Yes | `NULL` | `REFERENCES statement_uploads(id)` (set when linked to a bank statement upload) |
| `external_tx_id` | `TEXT` | Yes | `NULL` | OFX `FITID` verbatim, or occurrence-indexed CSV fingerprint `{sha256}#{occurrence_index}` |
| `amount_cents` | `INTEGER` | No | — | Current authoritative signed amount in cents |
| `original_amount_cents` | `INTEGER` | Yes | `NULL` | Pre-settlement local amount when bank settled differently (e.g., tip or FX adjustment) |
| `amount_variance_cents` | `INTEGER` | No | `0` | `abs(transactions.amount_cents) - receipts.total_cents` (or vs. prior local amount) |
| `currency` | `TEXT` | No | `'CAD'` | 3-character ISO code (`length(currency) = 3`) |
| `tx_type` | `TEXT` | No | `'expense'` | `CHECK (tx_type IN ('expense', 'refund', 'income', 'transfer'))` |
| `related_tx_id` | `INTEGER` | Yes | `NULL` | `REFERENCES transactions(id) ON DELETE SET NULL`; links refund -> parent expense or mutual transfer pair |
| `merchant_raw` | `TEXT` | No | — | Non-blank display merchant name (`length(trim(merchant_raw)) > 0`) |
| `bank_merchant_raw` | `TEXT` | Yes | `NULL` | Raw bank descriptor preserved when merged with a cleaner receipt/local merchant name |
| `merchant_normalized` | `TEXT` | No | — | Processor-prefix & location-stripped uppercase key for matching |
| `category` | `TEXT` | Yes | `NULL` | User category (copied from parent expense on refund auto-link) |
| `occurred_date` | `TEXT` | Yes | `NULL` | `YYYY-MM-DD`; actual purchase/receipt date |
| `posted_date` | `TEXT` | Yes | `NULL` | `YYYY-MM-DD`; bank settlement posting date |
| `effective_date` | `TEXT` | No | Generated | `GENERATED ALWAYS AS (COALESCE(occurred_date, posted_date)) STORED` |
| `cycle_key` | `TEXT` | No | — | `YYYY-MM` (28th-to-27th billing cycle derived from `effective_date` unless locked) |
| `cycle_key_locked` | `INTEGER` | No | `0` | `0` or `1`; set to `1` when user manually overrides `cycle_key` via `PATCH` |
| `source` | `TEXT` | No | — | `CHECK (source IN ('manual', 'receipt_ocr', 'statement_upload'))` |
| `reconciliation_status` | `TEXT` | No | — | `CHECK (reconciliation_status IN ('unmatched_local', 'cleared_bank', 'reconciled', 'manual_final', 'voided'))` |
| `notes` | `TEXT` | Yes | `NULL` | Free-form notes |
| `created_at` | `TEXT` | No | `datetime('now')` | UTC timestamp |
| `updated_at` | `TEXT` | No | `datetime('now')` | UTC timestamp |

**Table Constraints:**
- `UNIQUE(account_id, external_tx_id)` — guarantees idempotency across overlapping weekly statement uploads.
- `CHECK (related_tx_id IS NULL OR related_tx_id != id)` — prevents self-links.
- `CHECK (occurred_date IS NOT NULL OR posted_date IS NOT NULL)` — ensures `effective_date` is always populated.
- **Sign Convention `CHECK`:**
  - `tx_type = 'expense'` requires `amount_cents < 0`
  - `tx_type IN ('refund', 'income')` requires `amount_cents > 0`
  - `tx_type = 'transfer'` requires `amount_cents != 0`
- **State-Machine Column Coupling `CHECK`:** See Section 5.

---

### 3.4 `receipts`

Immutable record of extracted receipt facts (image or PDF) linked 1:1 to a transaction.

| Column | Type | Nullable | Default | Constraints & Notes |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `INTEGER` | No | Auto | `PRIMARY KEY` |
| `transaction_id` | `INTEGER` | Yes | `NULL` | `UNIQUE REFERENCES transactions(id) ON DELETE SET NULL` |
| `image_path` | `TEXT` | No | — | Content-addressed file path (`data/receipts/{sha256}.{ext}`, supporting JPG/PNG/WEBP/HEIC/GIF/PDF) |
| `image_sha256` | `TEXT` | No | — | `UNIQUE`, `length(image_sha256) = 64` — rejects duplicate receipt files (`409 Conflict`) |
| `merchant_name` | `TEXT` | No | — | Non-blank printed merchant name |
| `receipt_date` | `TEXT` | No | — | `YYYY-MM-DD` |
| `card_last4` | `TEXT` | Yes | `NULL` | `NULL` or 4 digits |
| `currency` | `TEXT` | No | `'CAD'` | 3-character ISO code |
| `subtotal_cents` | `INTEGER` | No | — | `>= 0` |
| `discount_cents` | `INTEGER` | No | `0` | `>= 0` (stored as positive magnitude; subtracted in math check) |
| `tax_cents` | `INTEGER` | No | `0` | `>= 0` |
| `tip_cents` | `INTEGER` | No | `0` | `>= 0` |
| `total_cents` | `INTEGER` | No | — | `> 0` |
| `raw_ocr_json` | `TEXT` | No | — | Raw JSON payload returned by the extraction model (e.g., OpenRouter Clairic `answers`, `confidence`, `p_null`) |
| `created_at` | `TEXT` | No | `datetime('now')` | UTC timestamp |

**Table Constraint:**
- `CHECK ((subtotal_cents - discount_cents + tax_cents + tip_cents) = total_cents)` — strict printed receipt balance.

---

### 3.5 `transaction_line_items`

Granular itemized lines for a transaction (purchased items, fees, discounts, taxes, tips, and settlement adjustments).

| Column | Type | Nullable | Default | Constraints & Notes |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `INTEGER` | No | Auto | `PRIMARY KEY` |
| `transaction_id` | `INTEGER` | No | — | `REFERENCES transactions(id) ON DELETE CASCADE` |
| `name` | `TEXT` | No | — | Non-blank item/charge label |
| `quantity` | `REAL` | No | `1` | `> 0` |
| `unit_price_cents` | `INTEGER` | No | — | Per-unit amount in cents |
| `total_cents` | `INTEGER` | No | — | Line total in cents |
| `item_type` | `TEXT` | No | `'item'` | `CHECK (item_type IN ('item', 'tax', 'tip', 'discount', 'adjustment'))` |

**Table Constraint (Item Sign Rules):**
- `item_type IN ('item', 'tax', 'tip')` requires `total_cents >= 0`
- `item_type = 'discount'` requires `total_cents <= 0`
- `item_type = 'adjustment'` allows any signed integer (used for FX or negative settlement variances)

**Application Invariant:** Whenever a transaction has 1 or more rows in `transaction_line_items`, `SUM(total_cents) == ABS(transactions.amount_cents)`.

---

### 3.6 `reconciliation_queue`

Staging queue for bank statement rows that scored in the review band (`50..79`) or triggered one of the 5 hard blocks (`wrong_account`, `fx_variance`, `amount_mismatch`, `ambiguous_score`).

| Column | Type | Nullable | Default | Constraints & Notes |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `INTEGER` | No | Auto | `PRIMARY KEY` |
| `upload_id` | `INTEGER` | No | — | `REFERENCES statement_uploads(id) ON DELETE CASCADE` |
| `account_id` | `INTEGER` | No | — | `REFERENCES accounts(id)` |
| `external_tx_id` | `TEXT` | No | — | Bank row's external ID |
| `posted_date` | `TEXT` | No | — | `YYYY-MM-DD` |
| `amount_cents` | `INTEGER` | No | — | `!= 0` |
| `merchant_raw` | `TEXT` | No | — | Raw bank descriptor |
| `merchant_normalized` | `TEXT` | No | — | Normalized bank descriptor |
| `candidate_tx_id` | `INTEGER` | Yes | `NULL` | `REFERENCES transactions(id) ON DELETE SET NULL` (must remain `'unmatched_local'` while `status = 'pending'`) |
| `match_score` | `INTEGER` | No | — | `CHECK (match_score BETWEEN 0 AND 105)` |
| `variance_type` | `TEXT` | No | — | `CHECK (variance_type IN ('none', 'tip_variance', 'fx_variance', 'amount_mismatch', 'wrong_account', 'ambiguous_score'))` |
| `match_reasons_json` | `TEXT` | No | — | JSON array of scoring & hard-block reason strings |
| `status` | `TEXT` | No | `'pending'` | `CHECK (status IN ('pending', 'merged', 'inserted_separate'))` |
| `resolved_tx_id` | `INTEGER` | Yes | `NULL` | `REFERENCES transactions(id) ON DELETE SET NULL` |
| `created_at` | `TEXT` | No | `datetime('now')` | UTC timestamp |
| `resolved_at` | `TEXT` | Yes | `NULL` | UTC timestamp set on `/merge` or `/insert` |

**Table Constraint:**
- `UNIQUE(account_id, external_tx_id)` — prevents duplicate staging of the same bank row.

---

### 3.7 `upload_merge_audit`

Pre-mutation snapshot table that guarantees **100% lossless statement rollback** (`DELETE /api/statements/{upload_id}`), reverting both local merges (including removing any balancing tip/adjustment line item) and cross-account transfer pairings.

| Column | Type | Nullable | Default | Constraints & Notes |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `INTEGER` | No | Auto | `PRIMARY KEY` (reverted in `ORDER BY id DESC` during rollback) |
| `upload_id` | `INTEGER` | No | — | `REFERENCES statement_uploads(id) ON DELETE CASCADE` |
| `audit_kind` | `TEXT` | No | — | `CHECK (audit_kind IN ('local_merge', 'cross_account_pair'))` |
| `transaction_id` | `INTEGER` | No | — | `REFERENCES transactions(id) ON DELETE CASCADE` |
| `prev_amount_cents` | `INTEGER` | No | — | Transaction's `amount_cents` before merge/pair |
| `prev_original_amount_cents` | `INTEGER` | Yes | `NULL` | Previous `original_amount_cents` |
| `prev_amount_variance_cents` | `INTEGER` | No | `0` | Previous `amount_variance_cents` |
| `prev_bank_merchant_raw` | `TEXT` | Yes | `NULL` | Previous `bank_merchant_raw` |
| `prev_account_id` | `INTEGER` | Yes | `NULL` | Previous `account_id` (restores `NULL` for unassigned receipts) |
| `prev_tx_type` | `TEXT` | No | — | Previous `tx_type` (`expense`/`refund`/`income`/`transfer`) |
| `prev_related_tx_id` | `INTEGER` | Yes | `NULL` | Previous `related_tx_id` |
| `prev_reconciliation_status` | `TEXT` | No | — | Previous `reconciliation_status` |
| `added_line_item_id` | `INTEGER` | Yes | `NULL` | `REFERENCES transaction_line_items(id) ON DELETE SET NULL`; deleted on rollback |
| `created_at` | `TEXT` | No | `datetime('now')` | UTC timestamp |

---

## 4. Database Indexes

| Index Name | Table & Columns | Purpose |
| :--- | :--- | :--- |
| `idx_tx_reconcile_lookup` | `transactions(account_id, reconciliation_status, occurred_date)` | Statement-to-local reconciliation candidate window (`-7d .. +2d`) |
| `idx_tx_reverse_lookup` | `transactions(account_id, reconciliation_status, posted_date)` | Reverse duplicate guard (`POST /api/transactions`) & statement-first receipt attach (`-2d .. +7d`) |
| `idx_tx_cycle_rollup` | `transactions(cycle_key, tx_type, reconciliation_status)` | Fast 28th-to-27th cycle rollups and filtered ledger queries |
| `idx_tx_related` | `transactions(related_tx_id)` | Refund parent lookups and cross-account transfer pair resolution |
| `idx_queue_pending` | `reconciliation_queue(status, upload_id)` | Pending queue listing and sidebar badge count |
| `idx_queue_candidate` | `reconciliation_queue(candidate_tx_id, status)` | Queue invalidation hook when an `unmatched_local` candidate is reconciled |

---

## 5. Transaction State Machine & Column Coupling

### Lifecycle Diagram

```mermaid
stateDiagram-v2
    [*] --> unmatched_local : Manual entry or receipt confirm (receipt-first)
    [*] --> manual_final : Manual cash entry (is_cash_final=true)
    [*] --> cleared_bank : Statement upload (net-new) or queue /insert

    unmatched_local --> reconciled : Statement auto-merge or queue /merge
    unmatched_local --> manual_final : PATCH reconciliation_status='manual_final'
    unmatched_local --> voided : PATCH reconciliation_status='voided'

    cleared_bank --> reconciled : Statement-first receipt confirm (attach_to_transaction_id)

    reconciled --> unmatched_local : DELETE /api/statements/{upload_id} (lossless rollback)
```

### DB-Enforced Column Coupling Matrix

Every row in `transactions` must satisfy one of these three exact column states (enforced via SQLite `CHECK`):

| `reconciliation_status` | `account_id` | `occurred_date` | `posted_date` | `external_tx_id` | `upload_id` | Included in Rollups? | Stale-Check Eligible? |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `unmatched_local` | Nullable | **NOT NULL** | `NULL` | `NULL` | `NULL` | Yes | Yes (`<= today - 14d`) |
| `manual_final` | Nullable | **NOT NULL** | `NULL` | `NULL` | `NULL` | Yes | No |
| `voided` | Nullable | **NOT NULL** | `NULL` | `NULL` | `NULL` | **No** | No |
| `cleared_bank` | **NOT NULL** | Nullable | **NOT NULL** | **NOT NULL** | **NOT NULL** | Yes | No |
| `reconciled` | **NOT NULL** | **NOT NULL** | **NOT NULL** | **NOT NULL** | **NOT NULL** | Yes | No |

---

## 6. Global Accounting Invariants

Enforced across all mutations and verified continuously by `assert_ledger_invariants()` in `tests/conftest.py`:

1. **Foreign Key Integrity:** `PRAGMA foreign_key_check` returns 0 rows.
2. **Line-Item Balance:** For every transaction with `>= 1` row in `transaction_line_items`, `SUM(transaction_line_items.total_cents) == ABS(transactions.amount_cents)`.
3. **Upload Row Accounting:** For every `statement_uploads` row, `rows_total == rows_inserted + rows_merged + rows_queued + rows_skipped`.
4. **No Duplicate Queue/Ledger External IDs:** Zero `pending` rows in `reconciliation_queue` share `(account_id, external_tx_id)` with any row in `transactions`.
5. **No Dangling Queue Candidates:** Zero `pending` rows in `reconciliation_queue` reference a `candidate_tx_id` whose `reconciliation_status != 'unmatched_local'`.
6. **Cycle Alignment:** For every `transactions` row with `cycle_key_locked == 0`, `cycle_key == cycle_key_for_date(effective_date)`.
7. **Refund Ceiling:** For every `tx_type = 'refund'` with `related_tx_id IS NOT NULL`, `amount_cents <= ABS(parent.amount_cents)`.

### Cycle Rollup Formulas (`GET /api/transactions`)

All rollups exclude `reconciliation_status = 'voided'`:
- `net_spend_cents = COALESCE(SUM(amount_cents), 0)` where `tx_type IN ('expense', 'refund')`
- `earned_income_cents = COALESCE(SUM(amount_cents), 0)` where `tx_type = 'income'`
- `transfers_net_cents = COALESCE(SUM(amount_cents), 0)` where `tx_type = 'transfer'` (equals `0` when cross-account transfers are paired)
- `stale_unmatched_count`: count of `reconciliation_status = 'unmatched_local'` in the cycle where `occurred_date <= today - 14 days`

---

## 7. API & Pydantic v2 Contracts (`app/schemas.py`)

All request and response models inherit from `StrictModel` (`model_config = ConfigDict(extra="forbid")`), rejecting unexpected fields with HTTP `422`. TypeScript definitions in `frontend/src/api/types.ts` mirror these schemas 1:1.

### 7.1 Domain Enumerations

| Type | Allowed Literal Values |
| :--- | :--- |
| `Institution` | `"cibc"`, `"amex"`, `"cash"`, `"other"` |
| `AccountType` | `"chequing"`, `"credit"`, `"cash"` |
| `TxType` | `"expense"`, `"refund"`, `"income"`, `"transfer"` |
| `TxSource` | `"manual"`, `"receipt_ocr"`, `"statement_upload"` |
| `ReconStatus` | `"unmatched_local"`, `"cleared_bank"`, `"reconciled"`, `"manual_final"`, `"voided"` |
| `LineItemType` | `"item"`, `"tax"`, `"tip"`, `"discount"`, `"adjustment"` |
| `VarianceType` | `"none"`, `"tip_variance"`, `"fx_variance"`, `"amount_mismatch"`, `"wrong_account"`, `"ambiguous_score"` |
| `FileFormat` | `"csv"`, `"ofx"`, `"qfx"` |
| `QueueStatus` | `"pending"`, `"merged"`, `"inserted_separate"` |

### 7.2 Cross-Field Validators

- **`NormalizedBankRow`:** `amount_cents != 0`.
- **`ReceiptConfirmRequest`:**
  - `(subtotal_cents - discount_cents + tax_cents + tip_cents) == total_cents`
  - If `line_items` is non-empty: `sum(i.total_cents for i in line_items) == total_cents`
- **`ManualTransactionCreate`:**
  - `tx_type == "expense"` requires `amount_cents < 0`
  - `tx_type in ("refund", "income")` requires `amount_cents > 0`
  - `tx_type == "transfer"` requires `amount_cents != 0`

### 7.3 Endpoint-to-Schema Mapping (`/api/*`)

| Method & Path | Request Schema | Response Schema (Status) |
| :--- | :--- | :--- |
| `GET /api/accounts` | — | `list[AccountResponse]` (`200`) |
| `POST /api/accounts` | `AccountCreate` | `AccountResponse` (`201`, `409` duplicate name) |
| `GET /api/transactions` | Query: `cycle`, `account_id`, `status`, `tx_type`, `search` | `CycleLedgerResponse` (`200`) |
| `POST /api/transactions` | `ManualTransactionCreate` | `ManualTransactionCreateResponse` (`201` created / `200` duplicate candidates) |
| `GET /api/transactions/{id}` | — | `TransactionResponse` (`200`, `404`) |
| `PATCH /api/transactions/{id}` | `TransactionPatch` | `TransactionResponse` (`200`, `404`, `422`) |
| `POST /api/accounts/{id}/statements` | Multipart `file` (`.csv`/`.ofx`/`.qfx`, <= 15 MB) | `StatementUploadSummary` (`201`, `409` duplicate SHA-256) |
| `GET /api/statements` | — | `list[StatementUploadSummary]` (`200`) |
| `DELETE /api/statements/{upload_id}` | — | Empty (`204`, `404`) |
| `POST /api/receipts/extract` | Multipart `file` (image or `.pdf`, <= 15 MB) | `ReceiptExtractResponse` (`200`, `409` duplicate SHA-256, `502` upstream error) |
| `POST /api/receipts/confirm` | `ReceiptConfirmRequest` | `TransactionResponse` (`201`, `409`, `422` math mismatch) |
| `GET /api/receipts/{id}/image` | — | Binary `FileResponse` (`image/*` or `application/pdf`, `200`, `404`) |
| `GET /api/reconciliation/queue` | — | `list[QueueItemResponse]` (`200`) |
| `POST /api/reconciliation/queue/{id}/merge` | `QueueMergeRequest` | `TransactionResponse` (`200`, `404`, `409`, `422`) |
| `POST /api/reconciliation/queue/{id}/insert` | — | `TransactionResponse` (`201`, `404`, `409`) |

---

## 8. Content-Addressed Storage Layout (`DATA_DIR`)

```text
data/
├── ledger.db                  # SQLite database (+ ledger.db-wal / ledger.db-shm in WAL mode)
├── receipts/
│   └── {image_sha256}.{ext}   # Immutable uploaded receipt images (.jpg/.png/.webp/.heic/.gif) and .pdf files
└── statements/
    └── {file_sha256}.{ext}    # Archived raw statement exports (.csv/.ofx/.qfx); cleaned up on rollback if unreferenced
```
