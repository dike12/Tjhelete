from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from app.db import open_connection
from tests.conftest import assert_ledger_invariants, assert_zbb_invariants

FIXTURES = Path(__file__).parent / "fixtures"


def test_partial_and_full_refund_auto_linking_across_cycles(
    client: TestClient,
    db_path: Path,
) -> None:
    amex = client.post(
        "/api/accounts",
        json={"name": "Amex Cobalt", "institution": "amex", "account_type": "credit"},
    ).json()

    # Original expense in cycle 2026-11 (Nov 25) with category 'Dining'
    w0_csv = (
        "Date,Description,Amount\n"
        "2026-11-25,ROCKSTAR HIBACHI TORONTO ON,32.50\n"
        "2026-11-26,METRO #442 TORONTO ON,50.00\n"
    ).encode("utf-8")
    r0 = client.post(
        f"/api/accounts/{amex['id']}/statements",
        files={"file": ("amex_w0.csv", w0_csv, "text/csv")},
    )
    assert r0.status_code == 201

    txs_nov = client.get("/api/transactions", params={"cycle": "2026-11"}).json()["transactions"]
    hibachi = next(t for t in txs_nov if "HIBACHI" in t["merchant_raw"])
    metro = next(t for t in txs_nov if "METRO" in t["merchant_raw"])

    # Categorize original expenses
    client.patch(f"/api/transactions/{hibachi['id']}", json={"category": "Dining"})
    client.patch(f"/api/transactions/{metro['id']}", json={"category": "Groceries"})

    # Partial refund ($10.00) and full refund ($50.00) in cycle 2026-12 (Dec 10)
    w1_csv = (
        "Date,Description,Amount\n"
        "2026-12-10,ROCKSTAR HIBACHI TORONTO ON,-10.00\n"
        "2026-12-10,METRO #442 TORONTO ON,-50.00\n"
    ).encode("utf-8")
    r1 = client.post(
        f"/api/accounts/{amex['id']}/statements",
        files={"file": ("amex_w1.csv", w1_csv, "text/csv")},
    )
    assert r1.status_code == 201
    assert r1.json()["refunds_linked"] == 2

    # Check refunds in 2026-12
    ledger_12 = client.get("/api/transactions", params={"cycle": "2026-12"}).json()
    txs_dec = ledger_12["transactions"]
    ref_hibachi = next(t for t in txs_dec if "HIBACHI" in t["merchant_raw"])
    ref_metro = next(t for t in txs_dec if "METRO" in t["merchant_raw"])

    assert ref_hibachi["tx_type"] == "refund"
    assert ref_hibachi["related_tx_id"] == hibachi["id"]
    assert ref_hibachi["related_tx"] is not None
    assert ref_hibachi["related_tx"]["id"] == hibachi["id"]
    assert ref_hibachi["related_tx"]["cycle_key"] == "2026-11"
    assert ref_hibachi["related_tx"]["account_name"] == "Amex Cobalt"
    assert ref_hibachi["category"] == "Dining"
    assert ref_hibachi["cycle_key"] == "2026-12"

    assert ref_metro["tx_type"] == "refund"
    assert ref_metro["related_tx_id"] == metro["id"]
    assert ref_metro["category"] == "Groceries"
    assert ref_metro["cycle_key"] == "2026-12"

    # Original Nov expenses were NOT mutated
    hibachi_after = client.get(f"/api/transactions/{hibachi['id']}").json()
    assert hibachi_after["amount_cents"] == -3250
    assert hibachi_after["cycle_key"] == "2026-11"
    assert ledger_12["summary"]["net_spend_cents"] == 6000  # +1000 + +5000 refunds

    with open_connection(db_path) as conn:
        assert_ledger_invariants(conn)


def test_staggered_multi_account_transfer_pairing_and_rollback(
    client: TestClient,
    db_path: Path,
) -> None:
    amex = client.post(
        "/api/accounts",
        json={"name": "Amex Cobalt", "institution": "amex", "account_type": "credit"},
    ).json()
    cibc = client.post(
        "/api/accounts",
        json={"name": "CIBC Chequing", "institution": "cibc", "account_type": "chequing"},
    ).json()

    # Day 1: Amex Cobalt receives $850 payment (+85000)
    amex_csv = (
        "Date,Description,Amount\n"
        "2026-12-01,PAYMENT RECEIVED - THANK YOU,-850.00\n"
    ).encode("utf-8")
    r_amex = client.post(
        f"/api/accounts/{amex['id']}/statements",
        files={"file": ("amex_day1.csv", amex_csv, "text/csv")},
    )
    assert r_amex.status_code == 201
    assert r_amex.json()["transfers_paired"] == 0

    amex_tx = client.get("/api/transactions", params={"cycle": "2026-12"}).json()["transactions"][0]
    assert amex_tx["tx_type"] == "transfer"
    assert amex_tx["related_tx_id"] is None

    # Day 4: CIBC Chequing posts -$850 with an UNFAMILIAR descriptor (not matching transfer regex)
    cibc_csv = b"2026-12-04,MISC DEBIT 9981,850.00,\n"
    r_cibc = client.post(
        f"/api/accounts/{cibc['id']}/statements",
        files={"file": ("cibc_day4.csv", cibc_csv, "text/csv")},
    )
    assert r_cibc.status_code == 201
    cibc_upload_id = r_cibc.json()["upload_id"]
    assert r_cibc.json()["transfers_paired"] == 1

    # Both rows are now mutually linked as transfer; net spend & income are 0; transfers_net_cents == 0
    ledger = client.get("/api/transactions", params={"cycle": "2026-12"}).json()
    assert ledger["summary"]["net_spend_cents"] == 0
    assert ledger["summary"]["earned_income_cents"] == 0
    assert ledger["summary"]["transfers_net_cents"] == 0

    tx_by_acc = {t["account_id"]: t for t in ledger["transactions"]}
    assert tx_by_acc[amex["id"]]["tx_type"] == "transfer"
    assert tx_by_acc[cibc["id"]]["tx_type"] == "transfer"
    assert tx_by_acc[amex["id"]]["related_tx_id"] == tx_by_acc[cibc["id"]]["id"]
    assert tx_by_acc[cibc["id"]]["related_tx_id"] == tx_by_acc[amex["id"]]["id"]
    assert tx_by_acc[amex["id"]]["related_tx"]["account_name"] == "CIBC Chequing"
    assert tx_by_acc[cibc["id"]]["related_tx"]["account_name"] == "Amex Cobalt"

    with open_connection(db_path) as conn:
        assert_ledger_invariants(conn)

    # Lossless rollback of Day 4 CIBC Chequing upload resets Day 1 Amex related_tx_id & tx_type
    r_del = client.delete(f"/api/statements/{cibc_upload_id}")
    assert r_del.status_code == 204

    amex_after = client.get(f"/api/transactions/{amex_tx['id']}").json()
    assert amex_after["tx_type"] == "transfer"
    assert amex_after["related_tx_id"] is None

    with open_connection(db_path) as conn:
        assert_ledger_invariants(conn)


def test_staggered_chequing_outflow_and_unlabeled_credit_inflow_pair_and_rollback(
    client: TestClient,
    db_path: Path,
) -> None:
    """Even when NEITHER side matches transfer keywords, chequing outflow + credit inflow pair."""
    cibc = client.post(
        "/api/accounts",
        json={"name": "CIBC Chequing", "institution": "cibc", "account_type": "chequing"},
    ).json()
    amex = client.post(
        "/api/accounts",
        json={"name": "Amex Cobalt", "institution": "amex", "account_type": "credit"},
    ).json()

    # Day 1: CIBC Chequing posts -$500 with generic descriptor -> starts as expense
    r1 = client.post(
        f"/api/accounts/{cibc['id']}/statements",
        files={"file": ("cibc.csv", b"2026-12-01,ONLINE DEBIT 123,500.00,\n", "text/csv")},
    )
    assert r1.status_code == 201
    cibc_tx = client.get("/api/transactions", params={"cycle": "2026-12"}).json()["transactions"][0]
    assert cibc_tx["tx_type"] == "expense"

    # Day 3: Amex posts +$500 with generic descriptor -> pairs with chequing outflow!
    r2 = client.post(
        f"/api/accounts/{amex['id']}/statements",
        files={"file": ("amex.csv", b"Date,Description,Amount\n2026-12-03,ONLINE CREDIT,-500.00\n", "text/csv")},
    )
    assert r2.status_code == 201
    assert r2.json()["transfers_paired"] == 1

    cibc_paired = client.get(f"/api/transactions/{cibc_tx['id']}").json()
    assert cibc_paired["tx_type"] == "transfer"
    assert cibc_paired["related_tx_id"] is not None

    # Rollback Amex upload -> CIBC row reverts back to tx_type='expense' and related_tx_id=None!
    r_del = client.delete(f"/api/statements/{r2.json()['upload_id']}")
    assert r_del.status_code == 204

    cibc_reverted = client.get(f"/api/transactions/{cibc_tx['id']}").json()
    assert cibc_reverted["tx_type"] == "expense"
    assert cibc_reverted["related_tx_id"] is None

    with open_connection(db_path) as conn:
        assert_ledger_invariants(conn)


def test_scotia_cibc_td_multi_bank_cashflow_and_zbb_conservation(
    client: TestClient,
    db_path: Path,
) -> None:
    """
    Verifies real Canadian multi-bank flow:
      - Scotia Chequing (payroll + transfers out + friend e-Transfer)
      - Scotia Savings (next-cycle cash holding)
      - CIBC Chequing (transfers in/out + rent matching payroll amount to verify no false pair)
      - TD Emergency Fund (savings account: transfers in + HISA interest as income)
    """
    scotia_cheq = client.post(
        "/api/accounts",
        json={"name": "Scotia Chequing", "institution": "scotia", "account_type": "chequing"},
    ).json()
    scotia_sav = client.post(
        "/api/accounts",
        json={"name": "Scotia Savings", "institution": "scotia", "account_type": "savings"},
    ).json()
    cibc_cheq = client.post(
        "/api/accounts",
        json={"name": "CIBC Chequing", "institution": "cibc", "account_type": "chequing"},
    ).json()
    td_sav = client.post(
        "/api/accounts",
        json={"name": "TD Emergency Fund", "institution": "td", "account_type": "savings"},
    ).json()

    # Set Day-1 opening balances (2026-11-01, inside cycle 2026-11)
    assert (
        client.post(
            f"/api/accounts/{scotia_cheq['id']}/opening-balance",
            json={"amount_cents": 500000, "cutover_date": "2026-11-01"},
        ).status_code
        == 201
    )
    assert (
        client.post(
            f"/api/accounts/{cibc_cheq['id']}/opening-balance",
            json={"amount_cents": 300000, "cutover_date": "2026-11-01"},
        ).status_code
        == 201
    )

    # 1. Scotia Chequing statement (modern headered Scotiabank CSV)
    scotia_cheq_csv = (
        "Filter,Date,Description,Sub-description,Status,Type of Transaction,Amount\n"
        "All,2026-11-15,Payroll Deposit,ACME CORP,Posted,Credit,2500.00\n"
        "All,2026-11-16,MB-TRANSFER,TO SAVINGS,Posted,Debit,1500.00\n"
        "All,2026-11-17,INTERAC E-TRANSFER,SELF CIBC,Posted,Debit,1200.00\n"
        "All,2026-11-18,INTERAC E-TRANSFER,DINNER WITH ALEX,Posted,Debit,80.00\n"
    ).encode("utf-8")
    r_sc = client.post(
        f"/api/accounts/{scotia_cheq['id']}/statements",
        files={"file": ("scotia_cheq.csv", scotia_cheq_csv, "text/csv")},
    )
    assert r_sc.status_code == 201

    # 2. Scotia Savings statement (classic 3-col Scotiabank CSV)
    scotia_sav_csv = b"2026-11-16,1500.00,MB-TRANSFER FROM CHEQUING\n"
    r_ss = client.post(
        f"/api/accounts/{scotia_sav['id']}/statements",
        files={"file": ("scotia_sav.csv", scotia_sav_csv, "text/csv")},
    )
    assert r_ss.status_code == 201
    assert r_ss.json()["transfers_paired"] == 1

    # 3. CIBC Chequing statement:
    #    - Nov 15 Rent -$2,500 (same date & magnitude as Scotia payroll -> MUST NOT pair!)
    #    - Nov 17 E-Transfer received +$1,200 (pairs with Scotia Chequing -$1,200!)
    #    - Nov 18 Internet Transfer -$500 (will pair with TD Savings +$500)
    #    - Nov 20 CIBC INTERNET BILL PAY AMERICAN EXPRESS CARDS -$100 (auto-recognized as transfer!)
    cibc_csv = (
        "2026-11-15,RENT PAYMENT LANDLORD,2500.00,\n"
        "2026-11-17,E-TRANSFER RECEIVED,,1200.00\n"
        "2026-11-18,INTERNET TRANSFER TO TD,500.00,\n"
        "2026-11-20,Internet Banking INTERNET BILL PAY 000000999999 AMERICAN EXPRESS CARDS,100.00,\n"
    ).encode("utf-8")
    r_cibc = client.post(
        f"/api/accounts/{cibc_cheq['id']}/statements",
        files={"file": ("cibc.csv", cibc_csv, "text/csv")},
    )
    assert r_cibc.status_code == 201
    assert r_cibc.json()["transfers_paired"] == 1

    # 4. TD Emergency Fund statement (5-col TD CSV):
    #    - Nov 19 TFR-FR CIBC +$500 (pairs with CIBC Chequing -$500!)
    #    - Nov 19 PTS TO: 00001234567 -$50 (TD Pre-authorized Transfer Service -> transfer!)
    #    - Nov 20 INTEREST CREDIT +$15.50 (unpaired savings deposit -> income!)
    td_csv = (
        '"2026-11-19","TFR-FR CIBC",,"500","500"\n'
        '"2026-11-19","PTS TO:  00001234567","50",,"450"\n'
        '"2026-11-20","INTEREST CREDIT",,"15.5","465.5"\n'
    ).encode("utf-8")
    r_td = client.post(
        f"/api/accounts/{td_sav['id']}/statements",
        files={"file": ("td.csv", td_csv, "text/csv")},
    )
    assert r_td.status_code == 201
    assert r_td.json()["transfers_paired"] == 1

    ledger_11 = client.get("/api/transactions", params={"cycle": "2026-11"}).json()
    txs = ledger_11["transactions"]

    payroll = next(t for t in txs if "Payroll Deposit" in t["merchant_raw"])
    rent = next(t for t in txs if "RENT PAYMENT" in t["merchant_raw"])
    friend_etf = next(t for t in txs if "DINNER WITH ALEX" in t["merchant_raw"])
    td_interest = next(t for t in txs if "INTEREST CREDIT" in t["merchant_raw"])
    td_pts = next(t for t in txs if "PTS TO:" in t["merchant_raw"])
    cibc_bill_pay = next(t for t in txs if "INTERNET BILL PAY" in t["merchant_raw"])
    sc_to_sav = next(t for t in txs if "TO SAVINGS" in t["merchant_raw"])
    sav_from_sc = next(t for t in txs if "FROM CHEQUING" in t["merchant_raw"])
    sc_to_cibc = next(t for t in txs if "SELF CIBC" in t["merchant_raw"])
    cibc_from_sc = next(t for t in txs if "E-TRANSFER RECEIVED" in t["merchant_raw"])
    cibc_to_td = next(t for t in txs if "INTERNET TRANSFER TO TD" in t["merchant_raw"])
    td_from_cibc = next(t for t in txs if "TFR-FR CIBC" in t["merchant_raw"])

    # Verify exact classifications & pairings
    assert payroll["tx_type"] == "income"
    assert payroll["related_tx_id"] is None
    assert rent["tx_type"] == "expense"
    assert rent["related_tx_id"] is None
    assert friend_etf["tx_type"] == "expense"
    assert friend_etf["related_tx_id"] is None
    assert td_interest["tx_type"] == "income"
    assert td_interest["related_tx_id"] is None
    assert td_pts["tx_type"] == "transfer"
    assert td_pts["related_tx_id"] is None
    assert cibc_bill_pay["tx_type"] == "transfer"
    assert cibc_bill_pay["related_tx_id"] is None

    for leg_a, leg_b in [
        (sc_to_sav, sav_from_sc),
        (sc_to_cibc, cibc_from_sc),
        (cibc_to_td, td_from_cibc),
    ]:
        assert leg_a["tx_type"] == "transfer"
        assert leg_b["tx_type"] == "transfer"
        assert leg_a["related_tx_id"] == leg_b["id"]
        assert leg_b["related_tx_id"] == leg_a["id"]

    # Net transfers == -15000 (unpaired -$50 PTS TO + -$100 INTERNET BILL PAY);
    # earned income == Payroll ($2500) + TD Interest ($15.50)
    assert ledger_11["summary"]["transfers_net_cents"] == -15000
    assert ledger_11["summary"]["earned_income_cents"] == 251550

    # Verify lagged income in ZBB: 2026-11 income sits in Next-Cycle Holding,
    # and unlocks cleanly in 2026-12 Prior-Cycle Income with zero transfer distortion
    b_11 = client.get("/api/budget/2026-11").json()
    b_12 = client.get("/api/budget/2026-12").json()
    assert b_11["next_cycle_holding_cents"] == 251550
    assert b_12["prior_cycle_actual_income_cents"] == 251550

    # Verify tx_type PATCH override + guardrails
    r_flip = client.patch(f"/api/transactions/{friend_etf['id']}", json={"tx_type": "transfer"})
    assert r_flip.status_code == 200
    assert r_flip.json()["tx_type"] == "transfer"

    # Cannot flip negative row to income, nor mutate opening_balance tx_type
    assert client.patch(f"/api/transactions/{friend_etf['id']}", json={"tx_type": "income"}).status_code == 422
    opening_tx = next(t for t in txs if t["tx_type"] == "opening_balance")
    assert client.patch(f"/api/transactions/{opening_tx['id']}", json={"tx_type": "income"}).status_code == 422

    # Flip friend e-Transfer back to expense
    assert client.patch(f"/api/transactions/{friend_etf['id']}", json={"tx_type": "expense"}).status_code == 200

    with open_connection(db_path) as conn:
        assert_ledger_invariants(conn)
        assert_zbb_invariants(conn, "2026-11")


def test_interac_deposit_not_misclassified_as_refund_and_liquid_transfer_rollback(
    client: TestClient,
    db_path: Path,
) -> None:
    scotia = client.post(
        "/api/accounts",
        json={"name": "Scotia Chequing", "institution": "scotia", "account_type": "chequing"},
    ).json()
    cibc = client.post(
        "/api/accounts",
        json={"name": "CIBC Chequing", "institution": "cibc", "account_type": "chequing"},
    ).json()

    # Outgoing e-Transfer (-$500) followed 5 days later by incoming e-Transfer (+$300) on same account,
    # plus another outgoing e-Transfer (-$400) that will pair with CIBC.
    scotia_csv = (
        'Filter,Date,Description,Sub-description,Type of Transaction,Amount,Balance\n'
        '"","2026-11-10","withdrawal","Free Interac E-Transfer ","Debit","-500.00","1000.00"\n'
        '"","2026-11-15","deposit","Free Interac E-Transfer ","Credit","300.00","1300.00"\n'
        '"","2026-11-18","withdrawal","Free Interac E-Transfer ","Debit","-400.00","900.00"\n'
    ).encode("utf-8")
    r_sc = client.post(
        f"/api/accounts/{scotia['id']}/statements",
        files={"file": ("scotia.csv", scotia_csv, "text/csv")},
    )
    assert r_sc.status_code == 201
    assert r_sc.json()["refunds_linked"] == 0

    txs_before = client.get("/api/transactions", params={"cycle": "2026-11"}).json()["transactions"]
    deposit_etf = next(t for t in txs_before if t["amount_cents"] == 30000)
    out_400 = next(t for t in txs_before if t["amount_cents"] == -40000)
    assert deposit_etf["tx_type"] == "income"
    assert deposit_etf["related_tx_id"] is None
    assert out_400["tx_type"] == "expense"

    # Upload CIBC receiving +$400 -> pairs Scotia -$400 & CIBC +$400 as transfer
    cibc_csv = b"2026-11-18,E-TRANSFER RECEIVED,,400.00\n"
    r_cibc = client.post(
        f"/api/accounts/{cibc['id']}/statements",
        files={"file": ("cibc.csv", cibc_csv, "text/csv")},
    )
    assert r_cibc.status_code == 201
    assert r_cibc.json()["transfers_paired"] == 1

    paired_sc = client.get(f"/api/transactions/{out_400['id']}").json()
    assert paired_sc["tx_type"] == "transfer"
    assert paired_sc["related_tx_id"] is not None

    # Lossless rollback of CIBC upload reverts Scotia -$400 back to expense & unlinked
    assert client.delete(f"/api/statements/{r_cibc.json()['upload_id']}").status_code == 204
    reverted_sc = client.get(f"/api/transactions/{out_400['id']}").json()
    assert reverted_sc["tx_type"] == "expense"
    assert reverted_sc["related_tx_id"] is None

    with open_connection(db_path) as conn:
        assert_ledger_invariants(conn)
        assert_zbb_invariants(conn, "2026-11")


def test_waived_bank_fee_linked_refund_excluded_from_uncategorized_warning(
    client: TestClient,
    db_path: Path,
) -> None:
    """An uncategorized expense fully offset by a same-cycle linked refund nets to $0 and
    must not trigger the Budget page's uncategorized warning; a partial refund still should."""
    cibc = client.post(
        "/api/accounts",
        json={"name": "CIBC Chequing", "institution": "cibc", "account_type": "chequing"},
    ).json()

    # Exact-offset waived bank fee: -$16.95 + +$16.95 on 2026-11-30 (cycle 2026-12)
    waived_csv = (
        "2026-11-30,Branch Transaction SERVICE CHARGE CAPPED MONTHLY FEE$16.95 RECORD-KEEPING N/A,16.95,\n"
        "2026-11-30,Branch Transaction SERVICE CHARGE DISCOUNT,,16.95\n"
    ).encode("utf-8")
    r_up = client.post(
        f"/api/accounts/{cibc['id']}/statements",
        files={"file": ("cibc_fee.csv", waived_csv, "text/csv")},
    )
    assert r_up.status_code == 201
    assert r_up.json()["refunds_linked"] == 1

    txs = client.get("/api/transactions", params={"cycle": "2026-12"}).json()["transactions"]
    fee = next(t for t in txs if t["amount_cents"] == -1695)
    rebate = next(t for t in txs if t["amount_cents"] == 1695)
    assert fee["tx_type"] == "expense"
    assert rebate["tx_type"] == "refund"
    assert rebate["related_tx_id"] == fee["id"]

    # Budget uncategorized count must be 0 because the pair cancels out to $0.00
    budget = client.get("/api/budget/2026-12").json()
    assert budget["uncategorized_count"] == 0
    assert budget["uncategorized_cents"] == 0

    # Now add a partial refund (-$50.00 expense + +$20.00 linked refund) -> still -$30.00 uncategorized!
    partial_csv = (
        "2026-12-01,ACME STORE TORONTO,50.00,\n"
        "2026-12-02,ACME STORE TORONTO,,20.00\n"
    ).encode("utf-8")
    r_up2 = client.post(
        f"/api/accounts/{cibc['id']}/statements",
        files={"file": ("cibc_partial.csv", partial_csv, "text/csv")},
    )
    assert r_up2.status_code == 201
    assert r_up2.json()["refunds_linked"] == 1

    budget2 = client.get("/api/budget/2026-12").json()
    assert budget2["uncategorized_count"] == 2
    assert budget2["uncategorized_cents"] == -3000

    with open_connection(db_path) as conn:
        assert_ledger_invariants(conn)
        assert_zbb_invariants(conn, "2026-12")
