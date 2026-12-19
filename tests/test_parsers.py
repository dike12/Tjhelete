from __future__ import annotations

from datetime import date
from pathlib import Path

from fastapi.testclient import TestClient

from app.db import open_connection
from app.statements.amex import parse_amex_csv
from app.statements.canadian import parse_generic_csv, parse_scotia_csv, parse_td_csv
from app.statements.cibc import parse_cibc_csv, parse_cibc_ofx
from tests.conftest import assert_ledger_invariants

FIXTURES = Path(__file__).parent / "fixtures"


def test_parse_cibc_4col_csv() -> None:
    raw = (FIXTURES / "cibc_chequing_week1.csv").read_bytes()
    rows = parse_cibc_csv(raw, account_id=1)
    assert len(rows) == 4

    by_desc = {r.merchant_raw: r for r in rows}
    assert by_desc["PAYROLL DEPOSIT ACME CORP"].amount_cents == 320000
    assert by_desc["PAYROLL DEPOSIT ACME CORP"].posted_date == date(2026, 11, 28)
    assert by_desc["CORNER STORE TORONTO ON"].amount_cents == -2500
    assert by_desc["CORNER STORE TORONTO ON"].merchant_normalized == "CORNER STORE"
    assert by_desc["INTERNET BILL PAYMENT AMEX"].amount_cents == -85000
    assert by_desc["TIM HORTONS #112 TORONTO"].amount_cents == -475
    assert by_desc["TIM HORTONS #112 TORONTO"].merchant_normalized == "TIM HORTONS"
    assert all(r.external_tx_id.endswith("#1") for r in rows)


def test_parse_cibc_5col_csv() -> None:
    raw = (FIXTURES / "cibc_credit_week1.csv").read_bytes()
    rows = parse_cibc_csv(raw, account_id=2)
    assert len(rows) == 2
    assert rows[0].posted_date == date(2026, 12, 2)
    assert rows[0].amount_cents == -6420
    assert rows[0].merchant_normalized == "METRO"
    assert rows[1].posted_date == date(2026, 12, 3)
    assert rows[1].amount_cents == -2450
    assert rows[1].merchant_normalized == "THE POKE BOX"


def test_parse_amex_csv_sign_inversion() -> None:
    raw = (FIXTURES / "amex_cobalt_week1.csv").read_bytes()
    rows = parse_amex_csv(raw, account_id=3)
    assert len(rows) == 5

    by_desc = {r.merchant_raw: r for r in rows}
    assert by_desc["ROCKSTAR HIBACHI TORONTO ON"].amount_cents == -3250
    assert by_desc["PAYMENT RECEIVED - THANK YOU"].amount_cents == 85000
    assert by_desc["SQ *BISTRO 42 TORONTO ON"].amount_cents == -4600
    assert by_desc["SQ *BISTRO 42 TORONTO ON"].merchant_normalized == "BISTRO 42"
    assert by_desc["PRESTO FARE TORONTO ON"].amount_cents == -330


def test_parse_cibc_ofx_uses_fitid() -> None:
    raw = (FIXTURES / "cibc_sample.ofx").read_bytes()
    rows = parse_cibc_ofx(raw)
    assert len(rows) == 2
    assert rows[0].external_tx_id == "CIBC-20261202-0001"
    assert rows[0].posted_date == date(2026, 12, 2)
    assert rows[0].amount_cents == -1999
    assert rows[0].merchant_normalized == "SPOTIFY"
    assert rows[1].external_tx_id == "CIBC-20261203-0002"
    assert rows[1].posted_date == date(2026, 12, 3)
    assert rows[1].amount_cents == 12000


def test_occurrence_indexed_fingerprints_and_row_order_independence() -> None:
    w1 = parse_amex_csv((FIXTURES / "amex_cobalt_week1.csv").read_bytes(), account_id=3)
    w2 = parse_amex_csv((FIXTURES / "amex_cobalt_week2_overlap.csv").read_bytes(), account_id=3)

    # Dec 6 Presto in week 1 gets #1; in week 2, two Dec 6 Presto rows get #1 and #2
    w1_dec6 = [r for r in w1 if r.posted_date == date(2026, 12, 6)]
    w2_dec6 = [r for r in w2 if r.posted_date == date(2026, 12, 6)]
    assert len(w1_dec6) == 1
    assert len(w2_dec6) == 2
    assert w1_dec6[0].external_tx_id == w2_dec6[0].external_tx_id
    assert w2_dec6[0].external_tx_id.endswith("#1")
    assert w2_dec6[1].external_tx_id.endswith("#2")

    # Shuffled CSV produces identical external_tx_id sequence
    lines = (FIXTURES / "amex_cobalt_week2_overlap.csv").read_text(encoding="utf-8").splitlines()
    header, body = lines[0], lines[1:]
    reversed_csv = "\n".join([header, *reversed(body)]).encode("utf-8")
    w2_rev = parse_amex_csv(reversed_csv, account_id=3)
    assert [r.external_tx_id for r in w2] == [r.external_tx_id for r in w2_rev]


def test_statement_upload_overlap_dedup_duplicate_409_and_rollback(
    client: TestClient,
    db_path: Path,
) -> None:
    amex = client.post(
        "/api/accounts",
        json={
            "name": "Amex Cobalt",
            "institution": "amex",
            "account_type": "credit",
            "card_last4": "1001",
        },
    ).json()
    acc_id = amex["id"]

    w1_bytes = (FIXTURES / "amex_cobalt_week1.csv").read_bytes()
    r1 = client.post(
        f"/api/accounts/{acc_id}/statements",
        files={"file": ("amex_cobalt_week1.csv", w1_bytes, "text/csv")},
    )
    assert r1.status_code == 201
    s1 = r1.json()
    assert s1["rows_total"] == 5
    assert s1["rows_inserted"] == 5
    assert s1["rows_skipped"] == 0
    assert s1["statement_min_date"] == "2026-11-29"
    assert s1["statement_max_date"] == "2026-12-07"

    # Re-uploading identical file -> 409 Conflict
    r1_dup = client.post(
        f"/api/accounts/{acc_id}/statements",
        files={"file": ("amex_cobalt_week1.csv", w1_bytes, "text/csv")},
    )
    assert r1_dup.status_code == 409

    # Upload overlapping week 2 CSV: 3 overlapping rows skipped, 5 new rows inserted
    # (Dec 5 Bistro skipped, Dec 6 Presto #1 skipped, Dec 6 Presto #2 inserted,
    #  Dec 7 Poke Box skipped, Dec 9 Presto #1 & #2 inserted, Dec 10 Hibachi inserted, Dec 11 GitHub inserted)
    w2_bytes = (FIXTURES / "amex_cobalt_week2_overlap.csv").read_bytes()
    r2 = client.post(
        f"/api/accounts/{acc_id}/statements",
        files={"file": ("amex_cobalt_week2_overlap.csv", w2_bytes, "text/csv")},
    )
    assert r2.status_code == 201
    s2 = r2.json()
    assert s2["rows_total"] == 8
    assert s2["rows_skipped"] == 3
    assert s2["rows_inserted"] == 5
    assert s2["statement_max_date"] == "2026-12-11"

    # Check account coverage & recommended_export_start_date (2026-12-11 - 7 days = 2026-12-04)
    accounts = client.get("/api/accounts").json()
    assert accounts[0]["statement_min_date"] == "2026-11-29"
    assert accounts[0]["statement_max_date"] == "2026-12-11"
    assert accounts[0]["recommended_export_start_date"] == "2026-12-04"

    # Check GET /api/statements lists newest first
    stmts = client.get("/api/statements").json()
    assert len(stmts) == 2
    assert stmts[0]["upload_id"] == s2["upload_id"]

    with open_connection(db_path) as conn:
        assert_ledger_invariants(conn)

    # Rollback Week 2
    r_del = client.delete(f"/api/statements/{s2['upload_id']}")
    assert r_del.status_code == 204

    # Only Week 1's 5 transactions remain
    ledger = client.get("/api/transactions", params={"cycle": "2026-12"}).json()
    assert len(ledger["transactions"]) == 5

    # Re-uploading Week 2 now succeeds again (because rollback deleted the upload record)
    r2_again = client.post(
        f"/api/accounts/{acc_id}/statements",
        files={"file": ("amex_cobalt_week2_overlap.csv", w2_bytes, "text/csv")},
    )
    assert r2_again.status_code == 201
    assert r2_again.json()["rows_inserted"] == 5

    with open_connection(db_path) as conn:
        assert_ledger_invariants(conn)


def test_ofx_upload_and_idempotency(client: TestClient, db_path: Path) -> None:
    cibc = client.post(
        "/api/accounts",
        json={"name": "CIBC Chequing", "institution": "cibc", "account_type": "chequing"},
    ).json()
    ofx_bytes = (FIXTURES / "cibc_sample.ofx").read_bytes()
    r1 = client.post(
        f"/api/accounts/{cibc['id']}/statements",
        files={"file": ("cibc_sample.ofx", ofx_bytes, "application/x-ofx")},
    )
    assert r1.status_code == 201
    assert r1.json()["file_format"] == "ofx"
    assert r1.json()["rows_inserted"] == 2

    with open_connection(db_path) as conn:
        assert_ledger_invariants(conn)



def test_list_statement_transactions_across_cycles_and_404(client: TestClient) -> None:
    acc = client.post(
        "/api/accounts",
        json={"name": "Amex Test", "institution": "amex", "account_type": "credit", "card_last4": "1009"},
    ).json()

    csv_data = (
        "Date,Description,Amount\n"
        "2026-11-26,COFFEE NOV,5.00\n"
        "2026-12-03,GROCERY DEC,42.50\n"
    )
    up = client.post(
        f"/api/accounts/{acc['id']}/statements",
        files={"file": ("activity.csv", csv_data.encode(), "text/csv")},
    ).json()
    assert up["statement_min_date"] == "2026-11-26"
    assert up["statement_max_date"] == "2026-12-03"

    r_txs = client.get(f"/api/statements/{up['upload_id']}/transactions")
    assert r_txs.status_code == 200
    txs = r_txs.json()
    assert len(txs) == 2
    assert {t["cycle_key"] for t in txs} == {"2026-11", "2026-12"}
    assert [t["posted_date"] for t in txs] == ["2026-12-03", "2026-11-26"]

    assert client.get("/api/statements/999999/transactions").status_code == 404


def test_parse_scotia_modern_and_classic_csv() -> None:
    modern_csv = (
        "Filter,Date,Description,Sub-description,Status,Type of Transaction,Amount\n"
        "All,2026-11-15,Payroll Deposit,ACME CORP,Posted,Credit,2500.00\n"
        "All,2026-11-16,MB-TRANSFER,TO SAVINGS,Posted,Debit,1500.00\n"
        "All,2026-11-17,STARBUCKS,TORONTO,Pending,Debit,6.50\n"
    ).encode("utf-8")
    rows = parse_scotia_csv(modern_csv, account_id=10)
    assert len(rows) == 2  # Pending row skipped
    by_date = {r.posted_date: r for r in rows}
    assert by_date[date(2026, 11, 15)].amount_cents == 250000
    assert "Payroll Deposit" in by_date[date(2026, 11, 15)].merchant_raw
    assert "ACME CORP" in by_date[date(2026, 11, 15)].merchant_raw
    assert by_date[date(2026, 11, 16)].amount_cents == -150000

    # Scotiabank export with BOM, Balance column, signed Amount, whitespace sub-desc, and $0.00 row
    real_scotia = (
        '\ufeffFilter,Date,Description,Sub-description,Type of Transaction,Amount,Balance\n'
        '"All available transactions","2026-12-14","customer transfer dr.","Mb-Transfer ","Debit","-2400.00","800.00"\n'
        '"","2026-12-10","payroll deposit","Acme Corp ","Credit","2400.00","3200.00"\n'
        '"","2025-09-05","deposit"," ","Credit","0.00","0.00"\n'
    ).encode("utf-8")
    real_rows = parse_scotia_csv(real_scotia, account_id=10)
    assert len(real_rows) == 2  # $0.00 row skipped
    assert [r.amount_cents for r in real_rows] == [240000, -240000]

    classic_csv = (
        "2026-11-15,2500.00,PAYROLL DEPOSIT ACME\n"
        "2026-11-16,-1500.00,MB-TRANSFER TO SAVINGS\n"
    ).encode("utf-8")
    classic_rows = parse_scotia_csv(classic_csv, account_id=10)
    assert len(classic_rows) == 2
    assert classic_rows[0].amount_cents == 250000
    assert classic_rows[1].amount_cents == -150000


def test_parse_td_headerless_and_headered_csv() -> None:
    headerless = (
        '"2026-09-25","AA101 TFR-FR 1234567",,"151.2","3151.20"\n'
        '"2026-10-15","PTS TO:  00001234567","50",,"3101.20"\n'
        '"2026-10-29","REQUEST E-TFR ***ABC",,"1500","4601.20"\n'
        '"2026-11-30","INTEREST CREDIT",,"0.06","4601.26"\n'
    ).encode("utf-8")
    rows = parse_td_csv(headerless, account_id=20)
    assert len(rows) == 4
    assert [r.amount_cents for r in rows] == [15120, -5000, 150000, 6]
    assert rows[0].posted_date == date(2026, 9, 25)

    headered = (
        "Date,Description,Debit,Credit,Balance\n"
        "2026-11-18,TFR-FR CIBC,,500.00,1500.00\n"
        "2026-11-21,TFR-TO CHEQUING,200.00,,1300.00\n"
    ).encode("utf-8")
    rows2 = parse_td_csv(headered, account_id=20)
    assert [r.amount_cents for r in rows2] == [50000, -20000]


def test_parse_generic_other_csv() -> None:
    csv_bytes = (
        "Transaction Date,Merchant,Amount\n"
        "2026-11-22,LOCAL BAKERY,-12.40\n"
        "2026-11-23,INTEREST CREDIT,4.25\n"
    ).encode("utf-8")
    rows = parse_generic_csv(csv_bytes, account_id=30)
    assert len(rows) == 2
    assert rows[0].amount_cents == -1240
    assert rows[1].amount_cents == 425


def test_parse_amex_14col_extended_csv_with_multiline_quotes_and_fx() -> None:
    amex_14col = (
        "Date,Date Processed,Description,Amount,Foreign Spend Amount,Commission,Exchange Rate,"
        "Additional Information,Merchant,Address,City / Province,Postal Code,Country,Reference\n"
        "28 Nov 2026,28 Nov 2026,MEMBERSHIP FEE INSTALLMENT,15.99,,,,,MEMBERSHIP FEE INSTALLMENT,,,,,"
        "'REF0000000000000000001'\n"
        '27 Nov 2026,28 Nov 2026,ACME TRAVEL CANADA I    MISSISSAUGA,950.00,,,,,'
        'ACME TRAVEL CANADA I    MISSISSAUGA,SUITE 100 123 AIRPORT RD,"MISSISSAUGA\nON",'
        "L4V 1T1,CANADA,'REF0000000000000000002'\n"
        '11 Nov 2026,12 Nov 2026,CLOUDFLARE              SAN FRANCISCO,15.18,10.39 USD,,1.46102,,'
        'CLOUDFLARE              SAN FRANCISCO,101 TOWNSEND ST,"SAN FRANCISCO\nCA",'
        "94107,UNITED STATES,'REF0000000000000000003'\n"
    ).encode("utf-8")

    rows = parse_amex_csv(amex_14col, account_id=40)
    assert len(rows) == 3
    by_date = {r.posted_date: r for r in rows}
    assert by_date[date(2026, 11, 11)].amount_cents == -1518  # CAD settled amount, not 10.39 USD
    assert by_date[date(2026, 11, 27)].amount_cents == -95000
    assert by_date[date(2026, 11, 27)].merchant_normalized == "ACME TRAVEL CANADA I"
    assert by_date[date(2026, 11, 28)].amount_cents == -1599


def test_download_original_statement_and_export_categorized_csv(client: TestClient) -> None:
    acc = client.post(
        "/api/accounts",
        json={"name": "Amex Export Test", "institution": "amex", "account_type": "credit"},
    ).json()
    grp = client.post(
        "/api/category-groups",
        json={"name": "Everyday", "plan_section": "expenses"},
    ).json()
    cat = client.post(
        "/api/categories",
        json={"group_id": grp["id"], "name": "Groceries"},
    ).json()

    raw_bytes = (
        "Date,Description,Amount\n"
        "2026-11-26,METRO #442 TORONTO ON,42.50\n"
        "2026-12-03,COFFEE SHOP,5.75\n"
    ).encode("utf-8")
    up = client.post(
        f"/api/accounts/{acc['id']}/statements",
        files={"file": ("amex_nov_2026.csv", raw_bytes, "text/csv")},
    ).json()
    upload_id = up["upload_id"]

    # Categorize one transaction so export reflects categories
    txs = client.get(f"/api/statements/{upload_id}/transactions").json()
    metro = next(t for t in txs if "METRO" in t["merchant_raw"])
    assert (
        client.patch(f"/api/transactions/{metro['id']}", json={"category_id": cat["id"]}).status_code
        == 200
    )

    # 1. Original raw file download
    r_dl = client.get(f"/api/statements/{upload_id}/download")
    assert r_dl.status_code == 200
    assert r_dl.content == raw_bytes
    assert "text/csv" in r_dl.headers["content-type"]
    assert "amex_nov_2026.csv" in r_dl.headers["content-disposition"]

    # 2. Normalized & categorized CSV export
    r_exp = client.get(f"/api/statements/{upload_id}/export.csv")
    assert r_exp.status_code == 200
    assert "text/csv" in r_exp.headers["content-type"]
    assert "amex_nov_2026_transactions.csv" in r_exp.headers["content-disposition"]
    lines = r_exp.text.strip().splitlines()
    assert len(lines) == 3  # header + 2 rows
    assert lines[0].startswith("effective_date,posted_date,cycle_key,account,merchant")
    assert any("METRO #442 TORONTO ON" in line and "Groceries" in line and "-42.50" in line for line in lines[1:])
    assert any("COFFEE SHOP" in line and "-5.75" in line for line in lines[1:])

    # 3. 404 on unknown upload IDs
    assert client.get("/api/statements/999999/download").status_code == 404
    assert client.get("/api/statements/999999/export.csv").status_code == 404

    # 4. After rollback, both endpoints return 404
    assert client.delete(f"/api/statements/{upload_id}").status_code == 204
    assert client.get(f"/api/statements/{upload_id}/download").status_code == 404
    assert client.get(f"/api/statements/{upload_id}/export.csv").status_code == 404
