import base64
import hashlib
import hmac
import os
import sqlite3
import time
import uuid
from contextlib import contextmanager
from pathlib import Path

from cryptography.hazmat.primitives.ciphers.aead import AESGCM


class LimitReached(Exception):
    pass


class Store:
    def __init__(self, directory: Path, key: bytes) -> None:
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.path = directory / "panel.sqlite3"
        self.key = key
        self.encryption = AESGCM(key)
        with self.connection() as db:
            db.execute("PRAGMA journal_mode = WAL")
            db.executescript("""
                CREATE TABLE IF NOT EXISTS gateways (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    host TEXT NOT NULL,
                    port INTEGER NOT NULL,
                    admin_url TEXT NOT NULL,
                    platform TEXT NOT NULL,
                    proxy_secret BLOB NOT NULL,
                    admin_secret BLOB NOT NULL
                );
                CREATE TABLE IF NOT EXISTS accounts (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    grouping TEXT NOT NULL DEFAULT '',
                    gateway_id TEXT REFERENCES gateways(id) ON DELETE RESTRICT,
                    pinned INTEGER NOT NULL DEFAULT 0,
                    telegram_id TEXT UNIQUE,
                    telegram_name TEXT,
                    username TEXT,
                    created_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS sessions (
                    digest TEXT PRIMARY KEY,
                    expires_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS operations (
                    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                    id TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    status TEXT NOT NULL,
                    reference TEXT,
                    PRIMARY KEY (account_id, id)
                );
                CREATE INDEX IF NOT EXISTS accounts_by_gateway ON accounts(gateway_id);
            """)
        if os.name == "posix":
            self.path.chmod(0o600)

    @contextmanager
    def connection(self):
        db = sqlite3.connect(self.path, timeout=5)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys = ON")
        try:
            with db:
                yield db
        finally:
            db.close()

    def _seal(self, identity: str, value: str) -> bytes:
        nonce = os.urandom(12)
        return nonce + self.encryption.encrypt(nonce, value.encode(), identity.encode())

    def _unseal(self, identity: str, value: bytes) -> str:
        return self.encryption.decrypt(value[:12], value[12:], identity.encode()).decode()

    def account_key(self, account_id: str, purpose: str) -> str:
        key = hmac.digest(self.key, f"{purpose}:{account_id}".encode(), "sha256")
        return base64.urlsafe_b64encode(key).decode()

    def create_gateway(self, data: dict) -> dict:
        gateway_id = str(uuid.uuid4())
        with self.connection() as db:
            db.execute(
                "INSERT INTO gateways VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    gateway_id, data["name"], data["host"], data["port"], data["admin_url"],
                    data["platform"], self._seal(f"proxy:{gateway_id}", data["proxy_token"]),
                    self._seal(f"admin:{gateway_id}", data["admin_token"]),
                ),
            )
        return self.gateway(gateway_id)

    def gateway(self, gateway_id: str, secrets: bool = False) -> dict | None:
        with self.connection() as db:
            row = db.execute("SELECT * FROM gateways WHERE id = ?", (gateway_id,)).fetchone()
        if row is None:
            return None
        result = dict(row)
        proxy_secret = result.pop("proxy_secret")
        admin_secret = result.pop("admin_secret")
        if secrets:
            result["proxy_token"] = self._unseal(f"proxy:{gateway_id}", proxy_secret)
            result["admin_token"] = self._unseal(f"admin:{gateway_id}", admin_secret)
        return result

    def gateways(self) -> list[dict]:
        with self.connection() as db:
            rows = db.execute("SELECT id, name, host, port, admin_url, platform FROM gateways ORDER BY name")
            return [dict(row) for row in rows]

    def delete_gateway(self, gateway_id: str) -> bool:
        with self.connection() as db:
            return db.execute("DELETE FROM gateways WHERE id = ?", (gateway_id,)).rowcount == 1

    def create_account(self, name: str, grouping: str, gateway_id: str | None, limit: int) -> dict:
        account_id = str(uuid.uuid4())
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            if db.execute("SELECT count(*) FROM accounts").fetchone()[0] >= limit:
                raise LimitReached
            db.execute(
                "INSERT INTO accounts (id, name, grouping, gateway_id, created_at) VALUES (?, ?, ?, ?, ?)",
                (account_id, name, grouping, gateway_id, int(time.time())),
            )
        return self.account(account_id)

    def account(self, account_id: str) -> dict | None:
        with self.connection() as db:
            row = db.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()
        return dict(row) if row else None

    def accounts(self) -> list[dict]:
        with self.connection() as db:
            return [dict(row) for row in db.execute("SELECT * FROM accounts ORDER BY pinned DESC, created_at, id")]

    def update_account(self, account_id: str, values: dict) -> dict | None:
        fields = [key for key in ("name", "grouping", "gateway_id", "pinned") if key in values]
        if fields:
            assignments = ", ".join(f"{key} = ?" for key in fields)
            with self.connection() as db:
                db.execute(f"UPDATE accounts SET {assignments} WHERE id = ?", (*(values[key] for key in fields), account_id))
        return self.account(account_id)

    def remember_user(self, account_id: str, user: dict) -> None:
        username = next(iter(user.get("usernames", {}).get("active_usernames", [])), None)
        name = " ".join(part for part in (user.get("first_name"), user.get("last_name")) if part)
        with self.connection() as db:
            db.execute(
                "UPDATE accounts SET telegram_id = ?, telegram_name = ?, username = ? WHERE id = ?",
                (str(user["id"]), name, username, account_id),
            )

    def clear_user(self, account_id: str) -> None:
        with self.connection() as db:
            db.execute(
                "UPDATE accounts SET telegram_id = NULL, telegram_name = NULL, username = NULL WHERE id = ?",
                (account_id,),
            )
            db.execute("DELETE FROM operations WHERE account_id = ?", (account_id,))

    def delete_account(self, account_id: str) -> None:
        with self.connection() as db:
            db.execute("DELETE FROM accounts WHERE id = ?", (account_id,))

    def put_session(self, token: str, lifetime: int) -> None:
        now = int(time.time())
        with self.connection() as db:
            db.execute("DELETE FROM sessions WHERE expires_at <= ?", (now,))
            db.execute("INSERT INTO sessions VALUES (?, ?)", (self._digest(token), now + lifetime))

    def session_valid(self, token: str) -> bool:
        if not token or len(token) > 128:
            return False
        with self.connection() as db:
            return db.execute(
                "SELECT 1 FROM sessions WHERE digest = ? AND expires_at > ?",
                (self._digest(token), int(time.time())),
            ).fetchone() is not None

    def drop_session(self, token: str) -> None:
        with self.connection() as db:
            db.execute("DELETE FROM sessions WHERE digest = ?", (self._digest(token),))

    def begin_operation(self, account_id: str, operation_id: str, kind: str) -> dict | None:
        with self.connection() as db:
            result = db.execute(
                "INSERT OR IGNORE INTO operations VALUES (?, ?, ?, 'pending', NULL)",
                (account_id, operation_id, kind),
            )
            if result.rowcount:
                return None
            return dict(db.execute(
                "SELECT kind, status, reference FROM operations WHERE account_id = ? AND id = ?",
                (account_id, operation_id),
            ).fetchone())

    def finish_operation(self, account_id: str, operation_id: str, status: str, reference: str | None = None) -> None:
        with self.connection() as db:
            db.execute(
                "UPDATE operations SET status = ?, reference = ? WHERE account_id = ? AND id = ?",
                (status, reference, account_id, operation_id),
            )

    def begin_payment(self, account_id: str, operation_id: str, reference: str) -> bool:
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            unresolved = db.execute(
                "SELECT 1 FROM operations WHERE account_id = ? AND kind = 'invoice' AND reference = ? "
                "AND status IN ('pending', 'unknown', 'verification')",
                (account_id, reference),
            ).fetchone()
            if unresolved:
                return False
            return db.execute(
                "INSERT OR IGNORE INTO operations VALUES (?, ?, 'invoice', 'pending', ?)",
                (account_id, operation_id, reference),
            ).rowcount == 1

    def pending_payment(self, account_id: str, reference: str) -> bool:
        with self.connection() as db:
            return db.execute(
                "SELECT 1 FROM operations WHERE account_id = ? AND kind = 'invoice' AND reference = ? "
                "AND status IN ('pending', 'unknown', 'verification')",
                (account_id, reference),
            ).fetchone() is not None

    def reconcile_payment(self, account_id: str, reference: str) -> None:
        with self.connection() as db:
            db.execute(
                "UPDATE operations SET status = 'sent' WHERE account_id = ? AND kind = 'invoice' AND reference = ?",
                (account_id, reference),
            )

    def replace_message_reference(self, account_id: str, old: str, new: str, status: str) -> None:
        with self.connection() as db:
            db.execute(
                "UPDATE operations SET status = ?, reference = ? WHERE account_id = ? AND kind = 'message' AND reference = ?",
                (status, new, account_id, old),
            )

    @staticmethod
    def _digest(token: str) -> str:
        return hashlib.sha256(token.encode()).hexdigest()
