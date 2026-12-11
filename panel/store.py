import base64
import hashlib
import hmac
import json
import os
import sqlite3
import time
import uuid
from contextlib import contextmanager
from pathlib import Path

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from panel.device import DEVICE_FIELDS, generate_device_profile


class LimitReached(Exception):
    pass


ACCOUNT_SELECT = (
    "SELECT accounts.*, account_nodes.node_id AS proxy_node_id, account_egress.ip AS checked_exit_ip, "
    "account_egress.checked_at AS exit_checked_at, account_egress.ip_changes AS exit_ip_changes FROM accounts "
    "LEFT JOIN account_nodes ON account_nodes.account_id = accounts.id "
    "LEFT JOIN account_egress ON account_egress.account_id = accounts.id"
)


def proxy_signature(config: dict) -> bytes:
    encoded = json.dumps(config, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(encoded.encode()).digest()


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
                CREATE TABLE IF NOT EXISTS account_devices (
                    account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
                    device_model TEXT NOT NULL,
                    system_version TEXT NOT NULL,
                    application_version TEXT NOT NULL,
                    system_language_code TEXT NOT NULL,
                    user_agent TEXT NOT NULL,
                    browser_locale TEXT NOT NULL,
                    created_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS restored_session_keys (
                    account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
                    database_secret BLOB NOT NULL
                );
                CREATE TABLE IF NOT EXISTS sessions (
                    digest TEXT PRIMARY KEY,
                    expires_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS push_subscriptions (
                    id TEXT PRIMARY KEY,
                    session_digest TEXT NOT NULL REFERENCES sessions(digest) ON DELETE CASCADE,
                    generation TEXT NOT NULL,
                    subscription BLOB NOT NULL
                );
                CREATE INDEX IF NOT EXISTS push_by_session ON push_subscriptions(session_digest);
                CREATE TABLE IF NOT EXISTS operations (
                    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                    id TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    status TEXT NOT NULL,
                    reference TEXT,
                    PRIMARY KEY (account_id, id)
                );
                CREATE TABLE IF NOT EXISTS account_cleanup (
                    account_id TEXT NOT NULL,
                    worker TEXT NOT NULL CHECK (worker IN ('telegram', 'browser')),
                    retry_at REAL NOT NULL DEFAULT 0,
                    PRIMARY KEY (account_id, worker)
                );
                CREATE INDEX IF NOT EXISTS accounts_by_gateway ON accounts(gateway_id);
                CREATE TABLE IF NOT EXISTS proxy_nodes (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    protocol TEXT NOT NULL,
                    host TEXT NOT NULL,
                    port INTEGER NOT NULL,
                    revision TEXT NOT NULL,
                    config_secret BLOB NOT NULL,
                    last_check TEXT
                );
                CREATE TABLE IF NOT EXISTS account_nodes (
                    account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
                    node_id TEXT NOT NULL REFERENCES proxy_nodes(id) ON DELETE RESTRICT
                );
                CREATE TABLE IF NOT EXISTS account_egress (
                    account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
                    ip TEXT NOT NULL,
                    checked_at REAL NOT NULL,
                    ip_changes INTEGER NOT NULL DEFAULT 0
                );
                CREATE INDEX IF NOT EXISTS accounts_by_node ON account_nodes(node_id);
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

    def telegram_database_key(self, account_id: str) -> str:
        with self.connection() as db:
            row = db.execute("SELECT database_secret FROM restored_session_keys WHERE account_id = ?", (account_id,)).fetchone()
        if row is not None:
            return self._unseal(f"tdlib:{account_id}", row["database_secret"])
        return self.account_key(account_id, "tdlib")

    def init_demo_drafts(self) -> None:
        with self.connection() as db:
            db.execute("""CREATE TABLE IF NOT EXISTS demo_drafts (
                account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                chat_id INTEGER NOT NULL, topic_id INTEGER NOT NULL, draft BLOB NOT NULL,
                PRIMARY KEY (account_id, chat_id, topic_id)
            )""")

    def demo_draft(self, account: str, chat: int, topic: int) -> dict | None:
        with self.connection() as db:
            row = db.execute("SELECT draft FROM demo_drafts WHERE account_id=? AND chat_id=? AND topic_id=?",
                             (account, chat, topic)).fetchone()
        return json.loads(self._unseal(f"demo-draft:{account}:{chat}:{topic}", row["draft"])) if row else None

    def save_demo_draft(self, account: str, chat: int, topic: int, draft: dict | None) -> None:
        with self.connection() as db:
            if draft is None:
                db.execute("DELETE FROM demo_drafts WHERE account_id=? AND chat_id=? AND topic_id=?", (account, chat, topic))
            else:
                value = self._seal(f"demo-draft:{account}:{chat}:{topic}", json.dumps(draft))
                db.execute("INSERT OR REPLACE INTO demo_drafts VALUES (?, ?, ?, ?)", (account, chat, topic, value))

    def create_gateway(self, data: dict) -> dict:
        gateway_id = str(uuid.uuid4())
        with self.connection() as db:
            # The existing table requires values for the two unused management fields.
            db.execute(
                "INSERT INTO gateways (id, name, host, port, platform, proxy_secret, admin_url, admin_secret) "
                "VALUES (?, ?, ?, ?, ?, ?, '', X'')",
                (
                    gateway_id, data["name"], data["host"], data["port"],
                    data["platform"], self._seal(f"proxy:{gateway_id}", data["proxy_token"]),
                ),
            )
        return self.gateway(gateway_id)

    def update_gateway(self, gateway_id: str, data: dict) -> dict | None:
        proxy_token = data.get("proxy_token")
        secret = self._seal(f"proxy:{gateway_id}", proxy_token) if proxy_token is not None else None
        with self.connection() as db:
            row = db.execute(
                "UPDATE gateways SET name = ?, host = ?, port = ?, platform = ?, "
                "proxy_secret = coalesce(?, proxy_secret) WHERE id = ? RETURNING id, name, host, port, platform",
                (data["name"], data["host"], data["port"], data["platform"], secret, gateway_id),
            ).fetchone()
        return dict(row) if row else None

    def gateway(self, gateway_id: str, secrets: bool = False) -> dict | None:
        with self.connection() as db:
            row = db.execute("SELECT id, name, host, port, platform, proxy_secret FROM gateways WHERE id = ?",
                             (gateway_id,)).fetchone()
        if row is None:
            return None
        result = dict(row)
        proxy_secret = result.pop("proxy_secret")
        if secrets:
            result["proxy_token"] = self._unseal(f"proxy:{gateway_id}", proxy_secret)
        return result

    def gateways(self) -> list[dict]:
        with self.connection() as db:
            rows = db.execute("SELECT id, name, host, port, platform FROM gateways ORDER BY name")
            return [dict(row) for row in rows]

    def delete_gateway(self, gateway_id: str) -> bool:
        with self.connection() as db:
            return db.execute("DELETE FROM gateways WHERE id = ?", (gateway_id,)).rowcount == 1

    def save_proxy_nodes(self, nodes: list[dict]) -> tuple[list[dict], int]:
        saved = []
        duplicates = 0
        if not nodes:
            return saved, duplicates
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            existing = db.execute("SELECT id, config_secret FROM proxy_nodes").fetchall()
            signatures = {
                proxy_signature(json.loads(self._unseal(f"node:{identity}", secret)))
                for identity, secret in existing
            }
            for node in nodes:
                signature = proxy_signature(node["config"])
                if signature in signatures:
                    duplicates += 1
                    continue
                if len(existing) + len(saved) >= 1000:
                    raise LimitReached
                signatures.add(signature)
                identity, revision = str(uuid.uuid4()), uuid.uuid4().hex
                db.execute("INSERT INTO proxy_nodes VALUES (?, ?, ?, ?, ?, ?, ?, NULL)", (
                    identity, node["name"], node["config"]["type"], node["host"], node["port"], revision,
                    self._seal(f"node:{identity}", json.dumps(node["config"])),
                ))
                saved.append({"id": identity, "name": node["name"], "protocol": node["config"]["type"],
                              "host": node["host"], "port": node["port"], "check": None})
        return saved, duplicates

    def proxy_nodes(self) -> list[dict]:
        with self.connection() as db:
            rows = db.execute("SELECT id, name, protocol, host, port, last_check FROM proxy_nodes ORDER BY name, id")
            return [self.proxy_node_view(dict(row)) for row in rows]

    def proxy_node(self, identity: str, secrets: bool = False) -> dict | None:
        with self.connection() as db:
            row = db.execute("SELECT * FROM proxy_nodes WHERE id = ?", (identity,)).fetchone()
        if row is None:
            return None
        result = dict(row)
        secret = result.pop("config_secret")
        if secrets:
            result["config"] = json.loads(self._unseal(f"node:{identity}", secret))
        return self.proxy_node_view(result)

    @staticmethod
    def proxy_node_view(record: dict) -> dict:
        last_check = record.pop("last_check", None)
        return {**record, "check": json.loads(last_check) if last_check else None}

    def update_proxy_node(self, identity: str, name: str, replacement: dict | None) -> bool:
        with self.connection() as db:
            if replacement is None:
                return db.execute("UPDATE proxy_nodes SET name = ? WHERE id = ?", (name, identity)).rowcount == 1
            return db.execute(
                "UPDATE proxy_nodes SET name = ?, protocol = ?, host = ?, port = ?, revision = ?, "
                "config_secret = ?, last_check = NULL WHERE id = ?",
                (name, replacement["config"]["type"], replacement["host"], replacement["port"], uuid.uuid4().hex,
                 self._seal(f"node:{identity}", json.dumps(replacement["config"])), identity),
            ).rowcount == 1

    def record_proxy_check(self, identity: str, revision: str, check: dict) -> bool:
        with self.connection() as db:
            return db.execute("UPDATE proxy_nodes SET last_check = ? WHERE id = ? AND revision = ?",
                              (json.dumps(check), identity, revision)).rowcount == 1

    def delete_proxy_nodes(self, identities: list[str]) -> dict[str, list[str]]:
        deleted, bound, missing = [], [], []
        with self.connection() as db:
            for identity in dict.fromkeys(identities):
                removed = db.execute("""
                    DELETE FROM proxy_nodes WHERE id = ? AND NOT EXISTS (
                        SELECT 1 FROM account_nodes WHERE node_id = proxy_nodes.id
                    )
                """, (identity,)).rowcount
                if removed:
                    deleted.append(identity)
                elif db.execute("SELECT 1 FROM proxy_nodes WHERE id = ?", (identity,)).fetchone():
                    bound.append(identity)
                else:
                    missing.append(identity)
        return {"deleted": deleted, "bound": bound, "missing": missing}

    def create_account(self, name: str, grouping: str, gateway_id: str | None, limit: int, *,
                       proxy_node_id: str | None = None) -> dict:
        account_id = str(uuid.uuid4())
        now = int(time.time())
        device = generate_device_profile()
        columns = ", ".join(DEVICE_FIELDS)
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            if db.execute("SELECT count(*) FROM accounts").fetchone()[0] >= limit:
                raise LimitReached
            db.execute(
                "INSERT INTO accounts (id, name, grouping, gateway_id, created_at) VALUES (?, ?, ?, ?, ?)",
                (account_id, name, grouping, gateway_id, now),
            )
            db.execute(
                f"INSERT INTO account_devices (account_id, {columns}, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (account_id, *(device[field] for field in DEVICE_FIELDS), now),
            )
            if proxy_node_id:
                db.execute("INSERT INTO account_nodes VALUES (?, ?)", (account_id, proxy_node_id))
        return self.account(account_id)

    def account_device(self, account_id: str) -> dict[str, str] | None:
        columns = ", ".join(DEVICE_FIELDS)
        with self.connection() as db:
            row = db.execute(f"SELECT {columns} FROM account_devices WHERE account_id = ?", (account_id,)).fetchone()
        if row is not None:
            return dict(row)
        device = generate_device_profile()
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute(f"SELECT {columns} FROM account_devices WHERE account_id = ?", (account_id,)).fetchone()
            if row is not None:
                return dict(row)
            if db.execute("SELECT 1 FROM accounts WHERE id = ?", (account_id,)).fetchone() is None:
                return None
            db.execute(
                f"INSERT OR IGNORE INTO account_devices (account_id, {columns}, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (account_id, *(device[field] for field in DEVICE_FIELDS), int(time.time())),
            )
            row = db.execute(f"SELECT {columns} FROM account_devices WHERE account_id = ?", (account_id,)).fetchone()
        return dict(row) if row is not None else None

    def reserve_restored_storage(self, account_id: str, cleanup_at: float) -> None:
        # A failed or interrupted installation can leave a worker directory without an account.
        with self.connection() as db:
            db.execute("INSERT INTO account_cleanup (account_id, worker, retry_at) VALUES (?, 'telegram', ?)",
                       (account_id, cleanup_at))

    def restore_account(self, account_id: str, snapshot: dict, limit: int) -> dict:
        now = int(time.time())
        columns = ", ".join(DEVICE_FIELDS)
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            if db.execute("SELECT count(*) FROM accounts").fetchone()[0] >= limit:
                raise LimitReached
            db.execute("""
                INSERT INTO accounts (id, name, grouping, telegram_id, telegram_name, username, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
            """, (account_id, snapshot["name"], snapshot["grouping"], snapshot["telegram_id"],
                  snapshot["telegram_name"], snapshot["username"], now))
            db.execute(f"INSERT INTO account_devices (account_id, {columns}, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                       (account_id, *(snapshot["device"][field] for field in DEVICE_FIELDS), now))
            db.execute("INSERT INTO restored_session_keys VALUES (?, ?)",
                       (account_id, self._seal(f"tdlib:{account_id}", snapshot["database_key"])))
            db.execute("DELETE FROM account_cleanup WHERE account_id = ? AND worker = 'telegram'", (account_id,))
        return self.account(account_id)

    def account(self, account_id: str) -> dict | None:
        with self.connection() as db:
            row = db.execute(f"{ACCOUNT_SELECT} WHERE accounts.id = ?", (account_id,)).fetchone()
        return dict(row) if row else None

    def accounts(self) -> list[dict]:
        with self.connection() as db:
            return [dict(row) for row in db.execute(f"{ACCOUNT_SELECT} ORDER BY accounts.pinned DESC, accounts.created_at, accounts.id")]

    def record_account_egress(self, account_id: str, ip: str) -> dict:
        with self.connection() as db:
            check = db.execute("""
                INSERT INTO account_egress (account_id, ip, checked_at) VALUES (?, ?, ?)
                ON CONFLICT (account_id) DO UPDATE SET
                    ip = excluded.ip,
                    checked_at = excluded.checked_at,
                    ip_changes = account_egress.ip_changes + (account_egress.ip <> excluded.ip)
                RETURNING ip, checked_at, ip_changes
            """, (account_id, ip, time.time())).fetchone()
            return dict(check)

    def update_account(self, account_id: str, values: dict) -> dict | None:
        fields = [key for key in ("name", "grouping", "gateway_id", "pinned") if key in values]
        if fields or "proxy_node_id" in values:
            with self.connection() as db:
                if fields:
                    assignments = ", ".join(f"{key} = ?" for key in fields)
                    db.execute(f"UPDATE accounts SET {assignments} WHERE id = ?", (*(values[key] for key in fields), account_id))
                if "proxy_node_id" in values:
                    if node := values["proxy_node_id"]:
                        db.execute("INSERT INTO account_nodes VALUES (?, ?) ON CONFLICT(account_id) DO UPDATE SET node_id = excluded.node_id",
                                   (account_id, node))
                    else:
                        db.execute("DELETE FROM account_nodes WHERE account_id = ?", (account_id,))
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

    def delete_account(self, account_id: str, *, cleanup_workers: bool = False) -> bool:
        """Remove the record and report whether worker storage still needs cleanup."""
        with self.connection() as db:
            deleted = db.execute("DELETE FROM accounts WHERE id = ?", (account_id,)).rowcount
            if deleted and cleanup_workers:
                db.executemany(
                    "INSERT INTO account_cleanup (account_id, worker) VALUES (?, ?)",
                    ((account_id, "telegram"), (account_id, "browser")),
                )
            return db.execute("SELECT 1 FROM account_cleanup WHERE account_id = ?", (account_id,)).fetchone() is not None

    def pending_cleanup_count(self) -> int:
        with self.connection() as db:
            return db.execute("SELECT count(DISTINCT account_id) FROM account_cleanup").fetchone()[0]

    def due_account_cleanups(self, now: float) -> list[tuple[str, str]]:
        with self.connection() as db:
            rows = db.execute(
                "SELECT account_id, worker FROM account_cleanup WHERE retry_at <= ? "
                "ORDER BY retry_at, account_id, worker LIMIT 12", (now,),
            )
            return [(row["account_id"], row["worker"]) for row in rows]

    def finish_account_cleanup(self, account_id: str, worker: str) -> None:
        with self.connection() as db:
            db.execute("DELETE FROM account_cleanup WHERE account_id = ? AND worker = ?", (account_id, worker))

    def defer_account_cleanup(self, account_id: str, worker: str, retry_at: float) -> None:
        with self.connection() as db:
            db.execute("UPDATE account_cleanup SET retry_at = ? WHERE account_id = ? AND worker = ?",
                       (retry_at, account_id, worker))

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

    def save_push_subscription(self, identity: str, token: str, details: dict, previous: str | None) -> bool:
        session = self._digest(token)
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            if not db.execute("SELECT 1 FROM sessions WHERE digest = ? AND expires_at > ?", (session, int(time.time()))).fetchone():
                return False
            if previous and not db.execute(
                "SELECT 1 FROM push_subscriptions WHERE id = ? AND session_digest = ?", (previous, session),
            ).fetchone():
                return False
            data = self._seal(f"push:{identity}", json.dumps(details, separators=(",", ":")))
            db.execute(
                "INSERT INTO push_subscriptions VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET "
                "session_digest = excluded.session_digest, generation = excluded.generation, subscription = excluded.subscription",
                (identity, session, uuid.uuid4().hex, data),
            )
            if previous and previous != identity:
                db.execute("DELETE FROM push_subscriptions WHERE id = ? AND session_digest = ?", (previous, session))
            return True

    def push_subscriptions(self) -> list[dict]:
        with self.connection() as db:
            rows = db.execute(
                "SELECT p.*, s.expires_at FROM push_subscriptions p JOIN sessions s ON p.session_digest = s.digest "
                "WHERE s.expires_at > ?", (int(time.time()),),
            ).fetchall()
        return [{**dict(row), "subscription": json.loads(self._unseal(f"push:{row['id']}", row["subscription"]))} for row in rows]

    def push_is_current(self, identity: str, generation: str) -> bool:
        with self.connection() as db:
            return db.execute(
                "SELECT 1 FROM push_subscriptions p JOIN sessions s ON p.session_digest = s.digest "
                "WHERE p.id = ? AND p.generation = ? AND s.expires_at > ?", (identity, generation, int(time.time())),
            ).fetchone() is not None

    def expire_push(self, identity: str, generation: str) -> None:
        with self.connection() as db:
            db.execute("DELETE FROM push_subscriptions WHERE id = ? AND generation = ?", (identity, generation))

    def drop_push(self, identity: str, token: str) -> None:
        with self.connection() as db:
            db.execute("DELETE FROM push_subscriptions WHERE id = ? AND session_digest = ?", (identity, self._digest(token)))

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
