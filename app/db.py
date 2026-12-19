from __future__ import annotations

import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

from fastapi import Request

MIGRATIONS_DIR = Path(__file__).resolve().parent.parent / "migrations"
INIT_SQL_PATH = MIGRATIONS_DIR / "001_init.sql"


def open_connection(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(
        str(db_path),
        isolation_level=None,
        check_same_thread=False,
    )
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA busy_timeout = 5000")
    return conn


def init_db(db_path: Path) -> None:
    conn = open_connection(db_path)
    try:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS schema_migrations (
                version     TEXT PRIMARY KEY,
                applied_at  TEXT NOT NULL DEFAULT (datetime('now'))
            )
            """
        )
        applied = {
            str(r["version"])
            for r in conn.execute("SELECT version FROM schema_migrations").fetchall()
        }

        # Upgrade path for pre-V2 databases that already ran 001_init.sql before schema_migrations existed
        accounts_exists = (
            conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'accounts'"
            ).fetchone()
            is not None
        )
        if accounts_exists and "001_init.sql" not in applied:
            conn.execute(
                "INSERT INTO schema_migrations (version) VALUES ('001_init.sql')"
            )
            applied.add("001_init.sql")

        migration_files = sorted(MIGRATIONS_DIR.glob("*.sql"), key=lambda p: p.name)
        for mig_path in migration_files:
            version = mig_path.name
            if version in applied:
                continue

            sql = mig_path.read_text(encoding="utf-8")
            needs_fk_toggle = version != "001_init.sql"

            if needs_fk_toggle:
                conn.execute("PRAGMA foreign_keys = OFF")

            try:
                conn.executescript(sql)
                fk_violations = conn.execute("PRAGMA foreign_key_check").fetchall()
                if fk_violations:
                    raise RuntimeError(
                        f"Foreign key violations after applying {version}: "
                        f"{[dict(r) for r in fk_violations]}"
                    )
                conn.execute("PRAGMA foreign_keys = ON")
                conn.execute("PRAGMA journal_mode = WAL")
                conn.execute(
                    "INSERT INTO schema_migrations (version) VALUES (?)",
                    (version,),
                )
            except BaseException:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
                conn.execute("PRAGMA foreign_keys = ON")
                raise
    finally:
        conn.close()


@contextmanager
def immediate_transaction(conn: sqlite3.Connection) -> Iterator[sqlite3.Connection]:
    """Execute a block inside a single BEGIN IMMEDIATE ... COMMIT/ROLLBACK transaction."""
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield conn
    except BaseException:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise
    else:
        if conn.in_transaction:
            conn.execute("COMMIT")


def get_db(request: Request) -> Iterator[sqlite3.Connection]:
    settings = request.app.state.settings
    conn = open_connection(settings.db_path)
    try:
        yield conn
    finally:
        conn.close()
