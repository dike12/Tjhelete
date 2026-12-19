# Tjhelete

[![CI](https://github.com/dike12/Tjhelete/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/dike12/Tjhelete/actions/workflows/ci.yml)
[![Coverage](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/dike12/Tjhelete/badges/coverage.json)](https://github.com/dike12/Tjhelete/actions/workflows/ci.yml)
[![Tests](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/dike12/Tjhelete/badges/tests.json)](docs/TEST_MATRIX.md)
[![Python 3.11+](https://img.shields.io/badge/python-3.11%2B-3776AB?logo=python&logoColor=white)](pyproject.toml)
[![TypeScript Strict](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](frontend/tsconfig.json)
[![PWA Ready](https://img.shields.io/badge/PWA-installable-10B981)](frontend/public/manifest.webmanifest)
[![Last Commit](https://img.shields.io/github/last-commit/dike12/Tjhelete)](https://github.com/dike12/Tjhelete/commits/main)

**Self-hosted, privacy-first personal financial ledger, two-way receipt reconciliation engine, and zero-based budgeting PWA.**

Tjhelete eliminates the tradeoff between sharing banking credentials with third-party aggregators and maintaining brittle spreadsheets. Drop in CSV/OFX exports from Canadian banks and snap or share receipts (photos and digital Uber Eats PDFs) from your phone—Tjhelete reconciles receipts against cleared bank rows automatically, pairs cross-account transfers and waived fees, and tracks every cent against custom **28th–27th billing cycles** with a **1-cycle income lag**.

---

## Key Features

- **Idempotent Multi-Bank Statement Ingestion & Lossless Rollback**
  - Native parsers for **CIBC** (4/5-column CSV + OFX/QFX), **Scotiabank** (modern & classic CSV), **TD** (headerless & headered CSV), **American Express** (standard & 14-column extended FX CSV), plus generic CSV fallback.
  - Order-independent, occurrence-indexed SHA-256 deduplication so overlapping exports never drop legitimate same-day twin purchases.
  - Audit-backed **lossless rollback** (`DELETE /api/statements/{id}`) reverts merged receipts, cross-account transfer pairings, and refund links back to their exact pre-upload state.
  - Archives original statement files for download and exports enriched categorized CSVs.
- **Two-Way Receipt Reconciliation & Cash-Flow Graph**
  - Hybrid document extraction: zero-cost deterministic embedded-text PDF parser (`pypdfium2`) for digital Uber Eats receipts + pluggable **Vision LLM** fallback (**OpenRouter** / **Cloudflare Workers AI**), gated by exact-penny math validation before database commit.
  - Human-in-the-loop **Reconciliation Queue** for tip variances, FX differences, wrong-card mismatches, and ambiguous candidates.
  - Automatic bidirectional **cross-account transfer pairing** (Interac e-Transfers, credit card bill payments, internal transfers) and **refund / waived-fee linking** (cancelling `$0.00` pairs out of uncategorized warnings and collapsing them cleanly in the ledger).
  - Automatic receipt archiving and renaming (`YYYY-MM-DD - [Uber Eats - ]<Merchant>.<ext>`).
- **Zero-Based Budgeting Engine (Exact Integer Cents)**
  - All monetary values stored and calculated strictly as integer cents (`amount_cents`) in SQLite 3 (WAL mode, `FOREIGN KEYS ON`, `CHECK` constraints) behind strict Pydantic v2 (`extra="forbid"`).
  - Custom **28th–27th cycles** with **1-cycle lagged income** (`Prior Cycle Income` vs. `Next-Cycle Holding`), immutable **Starting Balances + Cutover Date** fencing (preserving historical uploads without double-counting), and dynamic **On-Budget vs. Tracking** account scopes.
  - Multi-category splits (manual or proportional by receipt line items using **largest-remainder rounding** to the exact cent), deterministic payee auto-categorization rules, self-healing **Credit Card Payment Reserves**, `Accumulate` / `Sweep` rollover policies, and an isolated **12-Cycle Annual Plan**.
- **Responsive Dark-Mode UI & Installable PWA**
  - React 18 + strict TypeScript (`strict: true`, `noUncheckedIndexedAccess`) + Tailwind CSS with live SVG **Cycle Spend Pacing** curve (**Exclude Fixed** toggle), desktop slide-over detail sheets, searchable **Legend** drawer (`?`), and a dedicated `<768px` phone layout with bottom nav and native bottom sheets.
  - Custom Service Worker (app-shell caching with strictly **network-only `/api/*`**), offline banner, iOS/Android standalone safe-area support, home-screen shortcuts, and **Android Web Share Target** to share PDF receipts directly into Capture.

---

## Architecture

```mermaid
flowchart LR
    Client["Desktop & Mobile PWA\n(React 18 · Strict TS · SW)"] -->|"HTTPS / Reverse Proxy"| API["FastAPI Backend\n(Uvicorn · Port 5001)"]
    API -->|"WAL · CHECK Constraints"| DB["SQLite 3\n(/data/ledger.db)"]
    API -->|"Archived Originals"| Vol["Persistent Volume\n(/data/statements · /data/receipts)"]
    API -->|"1. Deterministic PDF"| PDF["pypdfium2 Parser"]
    API -->|"2. Vision Fallback"| LLM["OpenRouter / Cloudflare AI"]
```

---

## Quick Start

### 1. Container Deployment (Podman / Docker Compose)

```bash
cp .env.example .env
# Edit .env and add your OPENROUTER_API_KEY (or Cloudflare AI credentials) for photo OCR
podman compose up -d --build
```

The container serves both the FastAPI API (`/api/*`) and compiled React SPA on `http://127.0.0.1:5001`, storing SQLite and archived statements/receipts in `./data`.

> **Self-Hosting Note:** Tjhelete intentionally omits built-in user authentication and is designed to sit behind your own HTTPS reverse proxy / SSO layer (e.g., Caddy + Authelia or Tailscale Serve).

### 2. Local Development

```bash
# Backend (Python 3.11+)
python3 -m venv .venv
.venv/bin/pip install -e ".[dev]"
.venv/bin/uvicorn app.main:app --reload --port 8000

# Frontend (Node 20+)
cd frontend
npm ci
npm run dev
```

---

## Verification & Test Suite

The test suite includes **89 automated `pytest` tests** asserting database `CHECK` constraints, multi-bank parser edge cases, deterministic & Vision receipt extraction, rollback snapshot equality, PWA headers, and end-to-end zero-based cash conservation invariants (see [docs/TEST_MATRIX.md](docs/TEST_MATRIX.md) and [docs/SCHEMA.md](docs/SCHEMA.md)).

```bash
# Backend tests
.venv/bin/pytest -v --strict-markers

# Frontend strict typecheck & production build
cd frontend && npm run typecheck && npm run build
```
