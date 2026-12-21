# Tjhelete Test Matrix

This document maps every automated verification check in **Tjhelete** across its 6-layer real-SQLite backend test suite (**89** collected `pytest` cases), its strict TypeScript/Vite frontend build gate, and its GitHub Actions CI pipeline.

---

## 1. Testing Principles & Execution Rules

| Rule | Implementation |
| :--- | :--- |
| **Zero Mocked Persistence** | Every repository, reconciliation, receipt, ZBB, Annual Plan, and FastAPI endpoint test runs against a fresh `tmp_path` SQLite database initialized directly from `migrations/001_init.sql` through `migrations/004_scotia_td_institutions.sql` with `PRAGMA foreign_keys = ON`. |
| **Isolated External HTTP Only** | Only outbound Vision/Extraction API calls are faked (`FakeReceiptExtractor`, `SequenceReceiptExtractor`, or `httpx.MockTransport` for `OpenRouterClairicExtractor` / `CloudflareClairicExtractor`). |
| **Global Invariant Gates** | `assert_ledger_invariants(conn)` (I-1..I-7) and `assert_zbb_invariants(conn, cycle_key)` (Z-1..Z-2) in `tests/conftest.py` verify database-wide accounting and zero-based cash conservation after mutations across Layers 2–6. |
| **Zero-Tolerance Pass Gate** | All runs must pass with **0 failures, 0 skipped, 0 xfailed, and 0 warnings** (Python, Pydantic `extra="forbid"`, SQLite, TypeScript `strict: true`, Vite). |

---

## 2. Layer Overview

| Layer | Scope | Test Module(s) | Cases | Primary Risk Mitigated |
| :--- | :--- | :--- | :---: | :--- |
| **Layer 1** | SQLite schema, migrations & `CHECK` constraints (V1–V4) | `tests/test_db_constraints.py` | 11 | Corrupted signs, illegal state-machine combinations, broken receipt/upload math, duplicate keys, invalid institutions/card suffixes/targets/splits |
| **Layer 2** | Cycle math, money/text utils, CRUD, CIBC/Amex/Scotia/TD/OFX parsers, download/export & idempotency | `tests/test_cycle.py`, `tests/test_parsers.py` | 32 | 28th–27th off-by-one dates, float rounding drift, Amex 3-col & 14-col parsing, Scotia/TD/generic formats, overlapping weekly CSV duplicates, raw/categorized exports |
| **Layer 3** | Bidirectional reconciliation, hard blocks, refunds, waived fees, multi-bank liquid transfers & rollbacks | `tests/test_reconciliation.py`, `tests/test_refunds_transfers.py` | 12 | Silent wrong-card/FX/overrun merges, twin double-matching, `NULL`-account theft, dangling queue pointers, unpaired Scotia/CIBC/TD transfers, e-Transfer false refunds, `$0.00` waived-fee false uncategorized alerts |
| **Layer 4** | Receipt OCR/PDF extraction, Clairic adapters, confirmation, date/merchant renaming & error logging | `tests/test_receipts.py` | 13 | Side effects during `/extract`, broken OCR math persistence, PDF-to-PNG rendering, deterministic digital Uber Eats PDF parsing, ungrouped deductions/adjustments, readable archive filenames, opaque 500s |
| **Layer 5** | Full V1 multi-account E2E lifecycle, exact rollback snapshot, SPA serving & PWA headers | `tests/test_e2e_lifecycle.py`, `tests/test_spa.py` | 3 | Multi-week rollup drift, non-lossless statement rollback, `/api` vs. SPA route collisions, stale PWA SW/manifest caching, broken `/share-target` fallback |
| **Layer 6** | V2 Zero-Based Budgeting, live migrations, opening balances, splits, payee rules, 12-cycle Annual Plan & E2E cash conservation | `tests/test_v2_migration_and_opening.py`, `tests/test_v2_zbb_envelopes.py`, `tests/test_v2_splits_and_rules.py`, `tests/test_v2_annual_plan.py`, `tests/test_v2_e2e_conservation.py` | 18 | Live V1->V2->V4 upgrade data loss, cutover fence leaks, lagged-income distortion, credit card reserve shortfalls, penny-rounding drift in receipt splits, Annual Plan leaking into real cash |
| **Frontend Gate** | Strict TypeScript & chunked Vite production bundle | `frontend/` (`tsc --noEmit`, `vite build`) | 2 checks | API contract drift (`types.ts` vs. `schemas.py`), unused vars/params, Recharts/vendor chunk regressions, broken asset builds |

---

## 3. Global Invariants Verified (`tests/conftest.py`)

### Ledger Invariants (`assert_ledger_invariants`)

| # | Invariant | SQL / Assertion Rule |
| :---: | :--- | :--- |
| **I-1** | Foreign Key Integrity | `PRAGMA foreign_key_check` returns 0 rows |
| **I-2** | Line-Item Balance | For every tx with `>= 1` line item, `SUM(transaction_line_items.total_cents) == ABS(transactions.amount_cents)` |
| **I-3** | Upload Row Accounting | For every `statement_uploads` row, `rows_total == rows_inserted + rows_merged + rows_queued + rows_skipped` |
| **I-4** | No Queue/Ledger ID Duplication | Zero `pending` `reconciliation_queue` rows share `(account_id, external_tx_id)` with `transactions` |
| **I-5** | No Dangling Queue Candidates | Zero `pending` `reconciliation_queue` rows point `candidate_tx_id` to a tx with `reconciliation_status != 'unmatched_local'` |
| **I-6** | Cycle Alignment | For every tx with `cycle_key_locked == 0`, `cycle_key == cycle_key_for_date(effective_date)` |
| **I-7** | Refund Ceiling | For every `tx_type = 'refund'` with `related_tx_id IS NOT NULL`, `amount_cents <= ABS(parent.amount_cents)` |

### Zero-Based Budgeting Invariants (`assert_zbb_invariants`)

| # | Invariant | SQL / Assertion Rule |
| :---: | :--- | :--- |
| **Z-1** | Split Conservation & Exclusivity | For every tx with `>= 1` split row, `SUM(transaction_splits.amount_cents) == transactions.amount_cents` and `transactions.category_id IS NULL` |
| **Z-2** | Fundamental Cash Conservation Identity | For every `cycle_key`, `OnBudgetLiquidBalance(<= cycle) == ReadyToAssign + NextCycleHolding + SUM(EnvelopeAvailable + UncoveredCreditOverspent) + SUM(CardReserveAvailable) + UncategorizedLiquid + InTransitTransferDelta` to the exact penny |

---

## 4. Checked-In Fixtures (`tests/fixtures/`)

| Fixture File | Format | Key Test Scenarios Covered |
| :--- | :--- | :--- |
| `cibc_chequing_week1.csv` | Headerless 4-col CSV | Payroll credit (`+$3200.00`), Corner Store (`-$25.00`), Amex bill payment (`-$850.00`), Tim Hortons (`-$4.75`) |
| `cibc_credit_week1.csv` | Headerless 5-col CSV (trailing card mask) | Metro `#442` (`-$64.20`), The Poke Box (`-$24.50`) |
| `amex_cobalt_week1.csv` | Headered 3-col CSV (inverted Amex signs) | Nov 29 Hibachi (`-$32.50`), Dec 1 Payment Received (`+$850.00`), Dec 5 Bistro 42 (`-$46.00`), Dec 6 Presto (`-$3.30`), Dec 7 Poke Box (`-$24.50`) |
| `amex_cobalt_week2_overlap.csv` | Overlapping headered 3-col CSV | Overlaps Dec 5–7 (`#1` skipped), adds 2nd Dec 6 Presto (`#2`), same-day Dec 9 Presto twins (`#1` & `#2`), Dec 10 partial refund (`+$10.00`), Dec 11 GitHub FX-sized charge (`-$14.15`) |
| `cibc_sample.ofx` | SGML/XML OFX | Verbatim `FITID` external IDs (`CIBC-20261202-0001`, `CIBC-20261203-0002`), debit & credit parsing |

---

## 5. Detailed Test Matrix

### Layer 1 — Database Constraints (`tests/test_db_constraints.py`)

| ID | Test Function | Trigger Condition | Expected Result |
| :--- | :--- | :--- | :--- |
| **L1-01** | `test_reject_positive_expense` | Insert `tx_type='expense'` with `amount_cents = +500` | `sqlite3.IntegrityError` |
| **L1-02** | `test_reject_negative_refund` | Insert `tx_type='refund'` with `amount_cents = -500` | `sqlite3.IntegrityError` |
| **L1-03** | `test_reject_cleared_bank_missing_external_tx_id` | Insert `reconciliation_status='cleared_bank'` with `external_tx_id = NULL` | `sqlite3.IntegrityError` |
| **L1-04** | `test_reject_unmatched_local_with_external_tx_id` | Insert `reconciliation_status='unmatched_local'` with non-null `external_tx_id` | `sqlite3.IntegrityError` |
| **L1-05** | `test_reject_broken_receipt_math` | Insert `receipts` where `3500 - 0 + 500 + 0 != 4100` | `sqlite3.IntegrityError` |
| **L1-06** | `test_reject_broken_upload_row_total` | Insert `statement_uploads` where `rows_total=5` but counts sum to `3` | `sqlite3.IntegrityError` |
| **L1-07** | `test_reject_duplicate_account_file_sha256` | Insert two `statement_uploads` with identical `(account_id, file_sha256)` | `sqlite3.IntegrityError` |
| **L1-08** | `test_reject_duplicate_account_external_tx_id` | Insert two `transactions` with identical `(account_id, external_tx_id)` | `sqlite3.IntegrityError` |
| **L1-09** | `test_reject_self_referencing_related_tx_id` | Update `transactions.related_tx_id = id` | `sqlite3.IntegrityError` |
| **L1-10** | `test_account_institution_scope_and_card_last4_or_5_constraints` | Accept `scotia`, `td`, `tracking`, 4/5-digit `card_last4`; reject `'rbc'`, `'off_budget'`, 3-digit/6-digit/non-digit `card_last4` | Valid inserts succeed; invalid rows raise `sqlite3.IntegrityError` |
| **L1-11** | `test_v2_zbb_opening_category_split_and_plan_constraints` | Duplicate active `opening_balance`, `by_date` without `target_date`, `none` with non-zero `target_cents`, zero-cent `transaction_splits`, negative `cycle_plans.planned_cents` | All 5 violations raise `sqlite3.IntegrityError` |

---

### Layer 2 — Core Math, Cycles, Ledger CRUD & Statement Parsers

#### `tests/test_cycle.py`

| ID | Test Function | Cases / Inputs | Expected Result & Invariants |
| :--- | :--- | :--- | :--- |
| **L2-01** | `test_cycle_key_boundaries` *(10 parametrized)* | `2026-11-27`, `2026-11-28`, `2026-12-01`, `2026-12-27`, `2026-12-28`, `2027-01-27`, leap year `2028-02-27`/`28`/`29`, `2028-03-27` | Exact 28th–27th `YYYY-MM` rollover including Dec->Jan and leap-year Feb 28/29 -> `2028-03` |
| **L2-02** | `test_cycle_bounds` *(4 parametrized)* | `2026-12`, `2027-01`, `2028-03`, `2026-01` | Exact `(start_date, end_date)` tuples (`28th` prior month to `27th` named month) |
| **L2-03** | `test_parse_cents_exact` | `"32.50"`, `"$1,234.56"`, `"-850.00"`, `"($19.99)"`, `"0.10"`, `"14.15"` | Exact integer cents via `Decimal` (no float drift) |
| **L2-04** | `test_merchant_normalization_and_similarity` | `SQ *`, `TST*`, `PAYPAL *`, `AMZN MKTP `, `#112`, `TORONTO ON`, `NORTH YORK ON`, `ON CA`, `CANADA` | Prefixes/locations/store numbers stripped; Jaro-Winkler & token Jaccard similarity verified |
| **L2-05** | `test_accounts_crud_and_duplicate_conflict` | `POST /api/accounts`, duplicate `POST`, `GET /api/accounts` | `201` created, `409` on duplicate name, `200` list + `I-1..I-7` |
| **L2-06** | `test_manual_transactions_rollups_and_patch` | Expenses across `2026-11`/`2026-12`, `is_cash_final`, refund, income, transfer, stale (>14d) voiding, cycle lock `PATCH`, search filter | Exact `net_spend_cents`, `earned_income_cents`, `transfers_net_cents`, `stale_unmatched_count`, `cycle_key_locked=True` + `I-1..I-7` |
| **L2-06b** | `test_cycle_lock_and_unlock_restores_natural_cycle` | Lock `Dec 1` tx to `2027-01`, test conflicting `cycle_key` + `cycle_key_locked=False` (`422`), unlock via `cycle_key_locked=False` | Unlock clears lock and restores natural `2026-12` cycle automatically, preserving invariant `I-6` + `I-1..I-7` |

#### `tests/test_parsers.py`

| ID | Test Function | Fixtures / Inputs | Expected Result & Invariants |
| :--- | :--- | :--- | :--- |
| **L2-07** | `test_parse_cibc_4col_csv` | `cibc_chequing_week1.csv` | 4 rows; debits negative, credits positive, normalized merchants, `#1` fingerprints |
| **L2-08** | `test_parse_cibc_5col_csv` | `cibc_credit_week1.csv` | 2 rows; 5th trailing card column ignored cleanly |
| **L2-09** | `test_parse_amex_csv_sign_inversion` | `amex_cobalt_week1.csv` | 5 rows; positive charges inverted to `< 0`, negative payment inverted to `> 0` |
| **L2-10** | `test_parse_cibc_ofx_uses_fitid` | `cibc_sample.ofx` | 2 rows; `FITID` preserved verbatim as `external_tx_id` |
| **L2-11** | `test_occurrence_indexed_fingerprints_and_row_order_independence` | `amex_cobalt_week1.csv`, `amex_cobalt_week2_overlap.csv` + reversed row order | Overlapping Dec 6 Presto `#1` matches across weeks, 2nd tap gets `#2`; reversed CSV produces identical IDs |
| **L2-12** | `test_statement_upload_overlap_dedup_duplicate_409_and_rollback` | Upload Week 1 -> duplicate Week 1 -> overlapping Week 2 -> `DELETE` Week 2 -> re-upload Week 2 | `409` duplicate file SHA-256; Week 2 skips 3, inserts 5; `recommended_export_start_date = max - 7d`; rollback restores count & allows clean re-upload + `I-1..I-7` |
| **L2-13** | `test_ofx_upload_and_idempotency` | `cibc_sample.ofx` via `POST /api/accounts/{id}/statements` | `201`, `file_format='ofx'`, 2 inserted + `I-1..I-7` |
| **L2-14** | `test_list_statement_transactions_across_cycles_and_404` | Multi-cycle CSV -> `GET /api/statements/{upload_id}/transactions` + unknown ID | Returns all rows across `2026-11`/`2026-12` newest first, matches `statement_min_date`/`statement_max_date`; `404` for missing upload |
| **L2-15** | `test_parse_scotia_modern_and_classic_csv` | Modern 7-col Status CSV (pending skipped), real 7-col BOM+Balance CSV (`$0.00` row skipped, whitespace sub-desc), classic 3-col headerless CSV | Exact integer cents and combined merchant descriptors across all 3 Scotiabank export variants |
| **L2-16** | `test_parse_td_headerless_and_headered_csv` | Real 5-col headerless TD CSV (`TFR-FR`, `PTS TO:`, `REQUEST E-TFR`, `INTEREST CREDIT`, unpadded decimals `151.2`/`50`/`1500`) + headered CSV | Exact integer cents (`15120`, `-5000`, `150000`, `6`) and dates |
| **L2-17** | `test_parse_generic_other_csv` | Generic headered `Transaction Date,Merchant,Amount` CSV | Clean auto-detection for `institution='other'` |
| **L2-18** | `test_parse_amex_14col_extended_csv_with_multiline_quotes_and_fx` | Real 14-col Amex Canada CSV (`28 Nov 2026`, multi-line quoted `"MISSISSAUGA\nON"`, `Foreign Spend Amount` USD vs CAD settled `Amount`, `Reference`) | Books exact CAD settled amounts (`-1518`, `-187300`, `-1599`), preserves dates & normalized merchants |
| **L2-19** | `test_download_original_statement_and_export_categorized_csv` | Upload CSV, categorize tx -> `GET /download` & `GET /export.csv` -> `DELETE` rollback -> re-fetch | `/download` returns exact verbatim bytes + `Content-Disposition` filename; `/export.csv` returns normalized categorized CSV; unknown & rolled-back IDs return `404` |

---

### Layer 3 — Reconciliation, Hard Blocks, Refunds & Multi-Bank Transfers

#### `tests/test_reconciliation.py`

| ID | Test Function | Scenario | Expected Result & Invariants |
| :--- | :--- | :--- | :--- |
| **L3-01** | `test_receipt_first_exact_merge_and_tip_variance_queue_merge` | Exact match Hibachi (`Nov 27` receipt vs `Nov 29` bank) + `+15%` tip Bistro 42 (`$40` receipt vs `$46` bank) -> queue `/merge` -> statement `DELETE` rollback | Hibachi auto-merges keeping `2026-11`; Bistro queues (`tip_variance`, score `75`), `/merge` sets `amount=-4600`, `original=-4000`, `variance=+600`, appends `tip` line item (`+600`); rollback reverts both cleanly + `I-1..I-7` |
| **L3-02** | `test_hard_blocks_wrong_card_lower_bank_overrun_and_fx` | 4 receipts vs Amex statement: cross-account wrong card (`8821` vs `1001`), bank lower (`$42 < $50`), overrun `>25%` (`$30` vs `$20`), FX (`USD $10` vs `CAD $14.15`) -> queue `/insert` & `/merge` | All 4 hard-blocked and queued with exact `variance_type` (`wrong_account`, `amount_mismatch`, `amount_mismatch`, `fx_variance`); `/insert` creates separate `cleared_bank`; FX `/merge` balances line items with `adjustment` + `I-1..I-7` |
| **L3-03** | `test_one_to_one_same_day_twin_consumption` | 1 local `$3.30` Presto entry vs 2 identical `$3.30` Dec 9 statement rows | 1st twin auto-merges (`reconciled`); 2nd twin inserts net-new (`cleared_bank`) + `I-1..I-7` |
| **L3-04** | `test_reverse_duplicate_guard_on_manual_post` | Statement posted first -> manual `POST /api/transactions` with `force_create=False` then `force_create=True` | `200` `created=False` with scored `duplicate_candidates`; `201` `created=True` when `force_create=True` + `I-1..I-7` |
| **L3-05** | `test_null_account_anti_theft_and_queue_invalidation_hook` | Unassigned (`account_id=NULL`) `"Corner Store"` `$25` receipt -> Day 1 Amex uploads `"UNKNOWN VENDOR"` `$25` -> Day 4 CIBC Chequing uploads `"CORNER STORE"` `$25` | Amex blocked by `NULL`-account anti-theft (`ambiguous_score`); CIBC auto-merges (`sim >= 0.85`); queue invalidation hook clears `candidate_tx_id` on Amex's pending queue row to `NULL` + `I-1..I-7` |
| **L3-06** | `test_stale_unmatched_counting_and_voiding` | `unmatched_local` entry 20 days old -> `PATCH` to `voided` | `stale_unmatched_count` drops `1 -> 0` and `net_spend_cents` excludes voided amount + `I-1..I-7` |

#### `tests/test_refunds_transfers.py`

| ID | Test Function | Scenario | Expected Result & Invariants |
| :--- | :--- | :--- | :--- |
| **L3-07** | `test_partial_and_full_refund_auto_linking_across_cycles` | Nov expenses (`2026-11`) categorized as Dining/Groceries -> Dec partial (`+$10`) & full (`+$50`) refunds (`2026-12`) | Both auto-linked (`related_tx_id`), inherit parent `category`, stay in `2026-12`, original Nov expenses untouched + `I-1..I-7` |
| **L3-08** | `test_staggered_multi_account_transfer_pairing_and_rollback` | Day 1 Amex `PAYMENT RECEIVED +$850` -> Day 4 CIBC Chequing `MISC DEBIT 9981 -$850` -> rollback Day 4 | Auto-paired mutually (`tx_type='transfer'`, `transfers_net_cents=0`, excluded from spend/income); rollback restores Day 1 Amex `related_tx_id=None` + `I-1..I-7` |
| **L3-09** | `test_staggered_chequing_outflow_and_unlabeled_credit_inflow_pair_and_rollback` | Day 1 CIBC Chequing generic debit `-$500` (`expense`) -> Day 3 Amex generic credit `+$500` -> rollback Day 3 | Chequing outflow + credit inflow pair as mutual `transfer`; rollback reverts CIBC row back to `tx_type='expense'` and `related_tx_id=None` + `I-1..I-7` |
| **L3-10** | `test_scotia_cibc_td_multi_bank_cashflow_and_zbb_conservation` | Full 4-account Canadian flow (`Scotia Chequing`, `Scotia Savings`, `CIBC Chequing`, `TD Emergency Fund`): Payroll `+$2,500` vs same-day Rent `-$2,500`, `MB-TRANSFER`, self `INTERAC E-TRANSFER`, `INTERNET TRANSFER`/`TFR-FR`, `PTS TO:`, friend `INTERAC E-TRANSFER`, TD `INTEREST CREDIT`, plus `PATCH tx_type` override & guardrails | Zero false pairing between payroll & rent; all 3 cross-bank transfers auto-pair; `PTS TO:` classified `transfer`; TD interest classified `income`; friend e-Transfer stays `expense`; `PATCH tx_type` validates sign & protects `opening_balance`; `2026-12` `prior_cycle_actual_income_cents == 251550` + `I-1..I-7`, `Z-1..Z-2` |
| **L3-11** | `test_interac_deposit_not_misclassified_as_refund_and_liquid_transfer_rollback` | Scotia Chequing `withdrawal Free Interac E-Transfer -$500` followed 5d later by `deposit Free Interac E-Transfer +$300`; paired `-$400` Scotia <-> CIBC e-Transfer rolled back | Incoming e-Transfer stays `income` (NOT falsely linked as `refund`); rolling back CIBC cleanly reverts Scotia's `-$400` from `transfer` back to `expense` (`related_tx_id=None`) + `I-1..I-7`, `Z-1..Z-2` |
| **L3-12** | `test_waived_bank_fee_linked_refund_excluded_from_uncategorized_warning` | CIBC Chequing same-cycle waived monthly fee (`-$16.95` + `+$16.95` discount) followed by a partial refund (`-$50.00` + `+$20.00`) | Exact `$0.00`-netting linked refund pair excluded from Budget `uncategorized_count`/`uncategorized_cents` (`0`/`0`), while partial refund still reports `2` rows (`-$30.00`) + `I-1..I-7`, `Z-1..Z-2` |

---

### Layer 4 — Receipt Pipeline, Clairic Adapters, PDF Rendering & Logging (`tests/test_receipts.py`)

| ID | Test Function | Scenario | Expected Result & Invariants |
| :--- | :--- | :--- | :--- |
| **L4-01** | `test_extract_is_side_effect_free_resolves_card_and_serves_image` | `POST /api/receipts/extract` -> verify 0 DB rows -> `POST /api/receipts/confirm` -> duplicate `/extract` -> `GET /api/receipts/{id}/image` | Zero DB writes on `/extract`; `card_last4` auto-resolves `resolved_account_id`; duplicate SHA-256 returns `409`; `/image` serves exact bytes + `I-1..I-7` |
| **L4-02** | `test_broken_ocr_math_flagged_in_extract_and_rejected_422_at_confirm` | OCR total off by `70` cents | `/extract` returns `200` with `math_valid=False, math_delta_cents=70`; `/confirm` rejects with `422` and 0 DB writes + `I-1..I-7` |
| **L4-03** | `test_statement_first_receipt_shifts_cycle_across_28th_and_survives_rollback` | Nov 29 bank post (`2026-12`) -> Nov 27 receipt attaches via `attach_to_transaction_id` -> `DELETE` statement upload | Cycle shifts `2026-12 -> 2026-11`, `bank_merchant_raw` preserved; statement rollback preserves receipt as `unmatched_local` (`source='receipt_ocr'`) + `I-1..I-7` |
| **L4-04** | `test_cloudflare_clairic_extractor_payload_and_response_parsing` | `CloudflareClairicExtractor` with `httpx.MockTransport` | Posts to Workers AI `/ai/run/@cf/cloudflare/clairic` with `images` + `fields`; parses `result.answers.*` into exact integer cents & balanced line items |
| **L4-05** | `test_openrouter_clairic_extractor_payload_and_response_parsing` | `OpenRouterClairicExtractor` with `httpx.MockTransport` (PNG image) | Posts to `https://openrouter.ai/api/alpha/extractions` with `X-Title: Tjhelete`, `model="cloudflare/clairic"`, raw `data_base64` (no `data:` prefix); parses `answers.*` cleanly |
| **L4-06** | `test_openrouter_clairic_extractor_renders_pdf_pages_to_png_images` | Real 2-page PDF rendered via `pypdfium2` + `Pillow` through `OpenRouterClairicExtractor` | Renders `receipt_page_1` & `receipt_page_2` as valid PNGs (`\x89PNG`), references both in `state`, parses Uber Eats fees/discount/tax/tip to exact total |
| **L4-07** | `test_pdf_receipt_extract_confirm_and_serve_application_pdf` | End-to-end PDF upload through `/api/receipts/extract`, `/confirm`, and `/image` | Saves `.pdf`, passes `application/pdf` MIME to extractor, serves `Content-Type: application/pdf` with exact PDF bytes + `I-1..I-7` |
| **L4-08** | `test_openrouter_upstream_error_and_missing_key_surface_502_with_logs` | Missing `OPENROUTER_API_KEY` and mocked OpenRouter `HTTP 400` response | Both return actionable `502` JSON detail (not opaque `500`), include `X-Request-Id`, and log upstream status/body |
| **L4-09** | `test_unhandled_exception_returns_correlated_json_500` | Extractor raises unhandled `KeyError` | Middleware returns JSON `500` with `ref: <X-Request-Id>` and logs correlated traceback |
| **L4-10** | `test_clairic_parser_handles_uber_eats_priced_charges_and_ignores_bare_quantities` | Uber Eats Metro payload containing unpriced `"Simply Delish \| 1"`, duplicate `"Bag Fee \| $0.33"`, and redundant `"Tip \| $5.00"` rows | Strips bare-quantity line, redundant `Tip` rows, and overshoot duplicate `Bag Fee`; 8 lines sum to exact `$52.70` (`5270` cents) |
| **L4-11** | `test_confirm_receipt_renames_pdf_with_date_uber_eats_and_merchant_and_handles_collisions` | Confirm two same-day Uber Eats Metro PDFs (first attached to `UBER EATS TORONTO`, second unattached), query `GET /api/receipts` with search filter & `?download=true` | Renames files to `2026-12-09 - Uber Eats - Metro.pdf` and `2026-12-09 - Uber Eats - Metro (2).pdf`, lists both via `GET /api/receipts`, sets `inline`/`attachment` `Content-Disposition` filename, preserves both PDFs + `I-1..I-7` |
| **L4-12** | `test_clairic_parser_keeps_individual_deductions_and_adjustments_separate` | Dec 13 Metro Uber Eats receipt with `Adjustments -$8.44`, `Delivery Discount -$4.49`, `Membership Benefit -$3.39`, `Promotion -$5.00`, and `$12.88` summary banner | Keeps all 4 deductions as separate typed rows (`adjustment` vs `discount`), drops summary banner & duplicate `Adjustments`, and reconciles `subtotal=$77.98`, `discount=$12.88`, `total=$67.81` |
| **L4-13** | `test_deterministic_uber_eats_pdf_parser_and_singleton_fee_dedupe` | 3-page Fresh Market Uber Eats digital PDF text (`$62.14`) + Clairic response with 4× `Service Fee` and 2× `Adjustments` | Deterministic parser extracts all 10 exact lines summing to `$62.14` with 0 Vision API calls; Clairic fallback deduplicates repeated singleton fees unconditionally |

---

### Layer 5 — End-to-End V1 Lifecycle & SPA Serving

| ID | Test Function | Module | Scenario & Assertions |
| :--- | :--- | :--- | :--- |
| **L5-01** | `test_full_multi_account_lifecycle_and_exact_week2_rollback_snapshot` | `tests/test_e2e_lifecycle.py` | 4 accounts (CIBC Chequing, CIBC Dividend, Amex Cobalt, Cash Wallet) + cash entry + 5 receipts + Week 1 uploads across all 3 bank accounts -> verifies exact `2026-11` (`-$32.50`) and `2026-12` (`-$204.25` spend, `+$3200.00` income, `$0.00` transfers) rollups and `account_coverage` -> snapshots every row of `transactions`, `receipts`, `transaction_line_items`, `reconciliation_queue` -> uploads overlapping Week 2 (skips 3, auto-merges 1, auto-links partial refund, queues 3, resolves tip merge + invalidates sibling queue item + inserts separate) -> rolls back Week 2 (`DELETE`) -> asserts **exact row-for-row equality** with pre-Week-2 snapshot + `I-1..I-7` |
| **L5-02** | `test_spa_static_fallback_and_api_404_isolation` | `tests/test_spa.py` | Serves `index.html` on `/` and client route `/reconcile`, serves `/assets/app.js`, and ensures unknown `/api/does-not-exist` still returns JSON `404` |
| **L5-03** | `test_pwa_manifest_service_worker_headers_and_share_target_fallback` | `tests/test_spa.py` | Verifies `/manifest.webmanifest` (`application/manifest+json`, `no-cache`), `/sw.js` (`javascript`, `no-cache`, `Service-Worker-Allowed: /`), `/` (`no-cache`), and `POST /share-target` (`303` redirect to `/capture`) |

---

### Layer 6 — V2 Zero-Based Budgeting, Splits, Payee Rules, Annual Plan & Cash Conservation

#### `tests/test_v2_migration_and_opening.py`

| ID | Test Function | Scenario | Expected Result & Invariants |
| :--- | :--- | :--- | :--- |
| **L6-01** | `test_live_v1_to_v2_migration_preserves_all_v1_data_and_fks` | Populate pure V1 DB (`001_init.sql`) with accounts, uploads, transactions, receipts, line items, queue, merge audit -> run `init_db()` twice (idempotency) | Applies `001`, `002`, `003`, `004` cleanly; 0 FK errors; all V1 rows survive verbatim with new defaults + `I-1..I-7` |
| **L6-02** | `test_opening_balance_isolation_and_single_opening_guard` | Set opening balances on Chequing (`+$4,000`), HISA (`+$10,000`), Amex (`-$650`), Tracking TFSA (`+$25,000`); attempt duplicate opening balance | Opening balances excluded from `earned_income_cents`, seed liquid cash & card opening debt accurately, Tracking TFSA isolated from ZBB; duplicate returns `409` + `I-1..I-7`, `Z-1..Z-2` |
| **L6-03** | `test_cutover_date_statement_fence_and_late_posting_preserved` | Set `cutover_date='2026-11-28'` -> upload statement with pre-cutover rows, post-cutover rows, and a late-posting row matching a post-cutover local receipt | Pre-cutover rows fenced/skipped; post-cutover rows & late-posting receipt merge survive + `I-1..I-7` |
| **L6-04** | `test_switch_account_scope_between_on_budget_and_tracking` | `PATCH /api/accounts/{id}` flipping `account_scope` between `on_budget` and `tracking` | Updates Ready to Assign & cash conservation immediately in both directions + `I-1..I-7`, `Z-1..Z-2` |
| **L6-05** | `test_edit_account_institution_and_5digit_amex_card_last4_or_5` | `PATCH /api/accounts/{id}` fixing mis-set institution (`cibc -> amex`), setting 5-digit Amex suffix (`10004`), verifying receipt 4-digit suffix matching (`0004` <-> `10004`) | Account updates cleanly; `cards_match` resolves 4-digit & 5-digit suffixes; invalid lengths rejected `422` + `I-1..I-7` |
| **L6-05b** | `test_create_account_with_starting_balance_and_zero_cutover_fence` | One-step `POST /api/accounts` with `opening_balance_cents` (`+$1,000`, `+$4,000`, `-$420`, `$0.00`) + `cutover_date='2026-12-14'` -> attempt duplicate opening balance -> upload historical Scotia & CIBC CSVs | Seeds exact RTA (`$5,000.00`) & card debt, fences all rows `<= 2026-12-14` (including on `$0.00` account), locks opening balance (`409` on second attempt) + `I-1..I-7`, `Z-1..Z-2` |
| **L6-05c** | `test_historical_uploads_preserved_in_ledger_while_fenced_from_zbb_after_cutover` | Upload 15 months of historical Scotia & CIBC statements BEFORE setting `opening_balance` + `cutover_date='2026-12-14'` (no rollback) -> upload post-cutover Dec 24 payroll | Historical rows stay 100% preserved & queryable in Ledger; ZBB (`RTA`, `Next-Cycle Holding`, `Card Reserves`) and `Working Balances` fence out pre-cutover rows with zero double-counting; Dec 24 flows cleanly + `I-1..I-7`, `Z-1..Z-2` |

#### `tests/test_v2_zbb_envelopes.py`

| ID | Test Function | Scenario | Expected Result & Invariants |
| :--- | :--- | :--- | :--- |
| **L6-06** | `test_lagged_income_holding_and_rta_unlock` | Income earned in `2026-11` -> check `2026-11` vs `2026-12` budget responses | `2026-11` parks income in `next_cycle_holding_cents`; `2026-12` unlocks it into `prior_cycle_actual_income_cents` & `ready_to_assign_cents` + `Z-1..Z-2` |
| **L6-07** | `test_envelope_move_card_reserve_self_healing_and_card_payment` | Funded credit spend -> reserve auto-earmarks; overspent credit category -> card shortfall warning -> `/move` from another envelope -> reserve self-heals to 100% Covered; direct card reserve assign & paired card payment | Exact reserve math, self-healing on cover, paired payment reduces debt & reserve equally + `I-1..I-7`, `Z-1..Z-2` |
| **L6-08** | `test_rollovers_cash_overspending_closeout_sweep_targets_and_autofill` | `accumulate` vs `sweep` policies, cash overspending RTA deduction, `POST /budget/{cycle}/sweep`, `refill`/`fixed`/`by_date` target needed math, `autofill` (`underfunded` & `copy_last_cycle`), `clear`, allocation audit events | All rollover, target, sweep, autofill, and clear behaviors conserve cash to the cent + `I-1..I-7`, `Z-1..Z-2` |
| **L6-09** | `test_category_group_rename_and_delete` | `PATCH /api/category-groups/{id}` (rename/section) and `DELETE /api/category-groups/{id}` (blocks non-empty group with `409`, succeeds on empty group with `204`) | Clean rename & guarded deletion + `I-1..I-7` |
| **L6-10** | `test_category_rename_and_delete` | `PATCH /api/categories/{id}` (rename/move group/target update) and `DELETE /api/categories/{id}` (detaches tx `category_id=NULL` while preserving ledger amounts & cascades allocations/plans) | Clean rename, group reassignment, target edits, and lossless deletion + `I-1..I-7`, `Z-1..Z-2` |

#### `tests/test_v2_splits_and_rules.py`

| ID | Test Function | Scenario | Expected Result & Invariants |
| :--- | :--- | :--- | :--- |
| **L6-11** | `test_multi_category_splits_validation_envelope_activity_and_clear` | `PUT /api/transactions/{id}/splits` (valid split, mismatched sum `422`, sign mismatch `422`), verify envelope activity per split category, `DELETE /splits` | Rejects broken sums/signs; distributes activity accurately across envelopes; clear restores uncategorized state + `I-1..I-7`, `Z-1..Z-2` |
| **L6-12** | `test_receipt_proportional_split_largest_remainder_exact_to_the_penny` | `POST /api/transactions/{id}/splits/from-receipt` on Uber Eats receipt with tax, tip, fees & discount across 2+ categories | Hamilton/Largest-Remainder allocation sums to parent `amount_cents` with zero rounding drift + `I-1..I-7`, `Z-1..Z-2` |
| **L6-13** | `test_deterministic_payee_rules_auto_categorize_without_overwriting_merged_local` | Create `exact`/`prefix`/`contains` rules (`POST /api/payee-rules`), upload statement matching rules + merging a manually categorized local tx, delete rule (`DELETE /api/payee-rules/{id}`) | Priority-ordered matching auto-categorizes new bank rows without overwriting existing user categories; rule deletion stops future matching + `I-1..I-7` |

#### `tests/test_v2_annual_plan.py` & `tests/test_v2_e2e_conservation.py`

| ID | Test Function | Scenario | Expected Result & Invariants |
| :--- | :--- | :--- | :--- |
| **L6-14** | `test_annual_plan_lagged_bridge_fill_forward_and_blueprint_math` | Create income stream (`POST /api/income-streams`), edit `PUT /api/plan/cells` with `fill_forward=True`, inspect `GET /api/plan/2027` | 1-cycle lagged `available_to_plan_cents` bridge (Dec prior year -> Jan), Fill Forward -> Dec, exact Expenses/Savings/Surplus totals; zero mutation to real ZBB cash |
| **L6-15** | `test_annual_plan_actual_delta_and_fund_from_plan` | Compare `view=plan`/`actual`/`delta` on `GET /api/plan/2027`, then invoke `POST /api/budget/2027-01/fund-from-plan` | Exact `Delta = Actual - Plan` and YTD performance bars; `fund-from-plan` copies blueprint targets into cycle assignments & logs audit event + `Z-1..Z-2` |
| **L6-16** | `test_full_three_cycle_e2e_conservation_invariants` | Complete 3-cycle (`2026-11` -> `2026-12` -> `2027-01`) E2E simulation with opening balances, lagged income, credit card purchases, overspending + self-healing move, Uber Eats receipt proportional split, payee rules, card payment, closeout sweep, tracking transfer, and statement rollback | `assert_ledger_invariants` and `assert_zbb_invariants` hold to the exact penny at every stage across all 3 cycles |

---

## 6. API Endpoint Coverage Cross-Reference (All 47 API Endpoints + PWA/SPA Routes)

| Endpoint | Happy Path Tests | Error / Edge-Case Tests |
| :--- | :--- | :--- |
| `GET /api/accounts` | L2-05, L2-12, L6-02..L6-05 | — |
| `POST /api/accounts` | L2-05, L2-06, L3-10, L5-01, L6-02..L6-05b | L2-05 (`409` duplicate name) |
| `PATCH /api/accounts/{id}` | L6-04 (scope switch), L6-05 (institution/5-digit card) | L6-05 (`422` invalid card suffix) |
| `POST /api/accounts/{id}/opening-balance` | L3-10, L6-02, L6-03, L6-16 | L6-02, L6-05b (`409` duplicate/immutable cutover) |
| `GET /api/transactions` | L2-06, L3-03, L3-06..L3-11, L5-01 | L2-06 (search/cycle/void exclusion) |
| `POST /api/transactions` | L2-06, L3-03, L3-04 (`force_create=True`), L5-01 | L3-04 (`200` `created=False` reverse duplicate guard) |
| `GET /api/transactions/{id}` | L2-06, L3-01, L3-05, L3-08, L3-11, L4-03 | — |
| `PATCH /api/transactions/{id}` | L2-06 (category, notes, `cycle_key_locked`, `voided`), L2-06b (cycle unlock), L3-06, L3-07, L3-10 (`tx_type`) | L2-06b (`422` conflicting unlock), L3-10 (`422` sign mismatch & `opening_balance` guard) |
| `PUT /api/transactions/{id}/splits` | L6-11, L6-16 | L6-11 (`422` sum & sign mismatch) |
| `DELETE /api/transactions/{id}/splits` | L6-11 | — |
| `POST /api/transactions/{id}/splits/from-receipt` | L6-12, L6-16 | L6-12 (proportional remainder rounding) |
| `POST /api/accounts/{id}/statements` | L2-12..L2-14, L3-01..L3-03, L3-05, L3-07..L3-12, L5-01, L6-03, L6-13, L6-16 | L2-12 (`409` duplicate `file_sha256`), L6-03 (cutover fence) |
| `GET /api/statements` | L2-12 | — |
| `GET /api/statements/{upload_id}/transactions` | L2-14, L2-19 | L2-14 (`404` unknown upload) |
| `GET /api/statements/{upload_id}/download` | L2-19 (verbatim original bytes) | L2-19 (`404` unknown & post-rollback) |
| `GET /api/statements/{upload_id}/export.csv` | L2-19 (normalized categorized CSV) | L2-19 (`404` unknown & post-rollback) |
| `DELETE /api/statements/{upload_id}` | L2-12, L3-01, L3-08, L3-09, L3-11, L4-03, L5-01, L6-16 | — |
| `GET /api/receipts` | L4-11 (archive listing, metadata, search filter) | — |
| `POST /api/receipts/extract` | L4-01..L4-03, L4-07, L5-01, L6-05 | L4-01 (`409` dup SHA-256), L4-08 (`502` upstream/key), L4-09 (`500` correlated) |
| `POST /api/receipts/confirm` | L4-01, L4-03 (statement-first), L4-07, L5-01, L6-12 | L4-02 (`422` math mismatch) |
| `GET /api/receipts/{id}/image` | L4-01 (`image/jpeg`), L4-07 (`application/pdf`), L4-11 (`inline` & `download=true` attachment) | — |
| `GET /api/reconciliation/queue` | L3-01, L3-02, L3-05, L5-01 | — |
| `POST /api/reconciliation/queue/{id}/merge` | L3-01 (tip line item), L3-02 (FX adjustment), L5-01 (queue invalidation) | — |
| `POST /api/reconciliation/queue/{id}/insert` | L3-02, L5-01 | — |
| `GET /api/category-groups` | L6-09 | — |
| `POST /api/category-groups` | L6-06..L6-16 | — |
| `PATCH /api/category-groups/{id}` | L6-09 | — |
| `DELETE /api/category-groups/{id}` | L6-09 | L6-09 (`409` non-empty group) |
| `GET /api/categories` | L6-10 | — |
| `POST /api/categories` | L6-06..L6-16 | — |
| `PATCH /api/categories/{id}` | L6-10 | — |
| `DELETE /api/categories/{id}` | L6-10 | — |
| `GET /api/income-streams` | L6-14 | — |
| `POST /api/income-streams` | L6-14, L6-15 | — |
| `GET /api/payee-rules` | L6-13 | — |
| `POST /api/payee-rules` | L6-13, L6-16 | — |
| `DELETE /api/payee-rules/{id}` | L6-13 | — |
| `GET /api/budget/{cycle_key}` | L3-10, L3-12, L6-02, L6-04, L6-06..L6-08, L6-11, L6-15, L6-16 | — |
| `PUT /api/budget/{cycle_key}/assignments/{cat_id}` | L6-07, L6-08, L6-11, L6-16 | — |
| `PUT /api/budget/{cycle_key}/card-reserves/{acc_id}` | L6-07, L6-16 | — |
| `POST /api/budget/{cycle_key}/move` | L6-07, L6-16 | — |
| `POST /api/budget/{cycle_key}/autofill` | L6-08 | — |
| `POST /api/budget/{cycle_key}/fund-from-plan` | L6-15 | — |
| `POST /api/budget/{cycle_key}/clear` | L6-08 | — |
| `POST /api/budget/{cycle_key}/sweep` | L6-08, L6-16 | — |
| `GET /api/plan/{year}` | L6-14, L6-15 | — |
| `PUT /api/plan/cells` | L6-14, L6-15 | — |
| `GET /{full_path:path}` & `POST /share-target` | L5-02 (SPA fallback, static assets), L5-03 (PWA manifest, SW headers, Web Share Target `303`) | L5-02 (`/api/*` `404` isolation) |

---

## 7. Frontend, CI & Container Verification Gates

| Check | Command / Trigger | What It Verifies |
| :--- | :--- | :--- |
| **Backend Full Suite** | `.venv/bin/pytest -v --strict-markers` | All **89** tests across Layers 1–6; 0 failures, 0 skips, 0 warnings |
| **Backend Coverage** | `.venv/bin/pytest --cov=app --cov-report=term-missing` | Line coverage across `app/` (~87%), exported to CI badge JSON on `main` |
| **TypeScript Strict Check** | `cd frontend && npm run typecheck` | `tsc --noEmit` with `strict: true`, `noUnusedLocals`, `noUnusedParameters`, `noUncheckedIndexedAccess` |
| **Frontend Production Build** | `cd frontend && npm run build` | Clean chunked Vite production bundle (`vendor`, `index`, `charts`) into `frontend/dist/` with 0 warnings |
| **GitHub Actions CI** | `.github/workflows/ci.yml` (`push` / `pull_request` on `main`) | Runs Backend Tests & Coverage (Python 3.11) + Frontend Typecheck & Build (Node 20), and publishes Shields.io `coverage.json` & `tests.json` to `badges` branch on `main` pushes |
| **Container Build (Podman)** | `podman compose up -d --build --force-recreate` | Multi-stage Node 20 -> Python 3.11 slim non-root build runs `npm run typecheck && npm run build` during image build |
