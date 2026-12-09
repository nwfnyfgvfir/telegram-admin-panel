import hashlib
import os
import sqlite3
from contextlib import closing
from pathlib import Path

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM


DEVICE_LIMIT = 5 * 1024 * 1024
SECURE_ITEMS = 10
SECURE_VALUE_LIMIT = 64 * 1024
STORAGE_EVENTS = {
    "web_app_device_storage_save_key": ("device", "save"),
    "web_app_device_storage_get_key": ("device", "get"),
    "web_app_device_storage_clear": ("device", "clear"),
    "web_app_secure_storage_save_key": ("secure", "save"),
    "web_app_secure_storage_get_key": ("secure", "get"),
    "web_app_secure_storage_clear": ("secure", "clear"),
    "web_app_secure_storage_restore_key": ("secure", "restore"),
}


class StorageError(Exception):
    pass


class MiniAppStorage:
    def __init__(self, path: Path, encryption: AESGCM, namespace: str) -> None:
        self.path = path
        self.encryption = encryption
        self.scope = hashlib.sha256(namespace.encode()).hexdigest()

    def request(self, event: str, request: dict) -> tuple[str, dict] | None:
        kind, operation = STORAGE_EVENTS[event]
        req_id = request.get("req_id")
        if not isinstance(req_id, str) or not 1 <= len(req_id) <= 128:
            return None
        prefix = f"{kind}_storage"
        reply = {"req_id": req_id}
        key = request.get("key")
        try:
            if operation != "clear" and (not isinstance(key, str) or not 1 <= len(key.encode()) <= 128):
                raise StorageError("KEY_INVALID")
            with closing(sqlite3.connect(self.path, timeout=1)) as connection, connection:
                connection.execute("CREATE TABLE IF NOT EXISTS entries (scope TEXT, kind TEXT, id TEXT, payload BLOB, size INTEGER, "
                                   "PRIMARY KEY (scope, kind, id))")
                if operation == "clear":
                    connection.execute("DELETE FROM entries WHERE scope = ? AND kind = ?", (self.scope, kind))
                    return f"{prefix}_cleared", reply
                identity = (self.scope, kind, hashlib.sha256(key.encode()).hexdigest())
                if operation == "save":
                    if "value" not in request:
                        raise StorageError("VALUE_INVALID")
                    self.save(connection, identity, key, request["value"])
                    return f"{prefix}_key_saved", reply
                value = self.get(connection, identity)
                if operation == "restore":
                    if value is None:
                        raise StorageError("KEY_NOT_FOUND")
                    return f"{prefix}_key_restored", {**reply, "value": value}
                if kind == "secure":
                    reply["can_restore"] = False
                return f"{prefix}_key_received", {**reply, "value": value}
        except StorageError as error:
            return f"{prefix}_failed", {**reply, "error": str(error)}
        except (OSError, sqlite3.Error, InvalidTag, UnicodeError, ValueError):
            return f"{prefix}_failed", {**reply, "error": "STORAGE_ERROR"}

    def get(self, connection: sqlite3.Connection, identity: tuple[str, str, str]) -> str | None:
        row = connection.execute("SELECT payload FROM entries WHERE scope = ? AND kind = ? AND id = ?", identity).fetchone()
        if row is None:
            return None
        encrypted = row[0]
        return self.encryption.decrypt(encrypted[:12], encrypted[12:], ":".join(identity).encode()).decode()

    def save(self, connection: sqlite3.Connection, identity: tuple[str, str, str], key: str, value) -> None:
        if value is None:
            connection.execute("DELETE FROM entries WHERE scope = ? AND kind = ? AND id = ?", identity)
            return
        if not isinstance(value, str):
            raise StorageError("VALUE_INVALID")
        encoded = value.encode()
        size = len(encoded) + len(key.encode())
        connection.execute("BEGIN IMMEDIATE")
        count, total = connection.execute("SELECT count(*), coalesce(sum(size), 0) FROM entries "
                                          "WHERE scope = ? AND kind = ? AND id <> ?", identity).fetchone()
        if identity[1] == "secure":
            if count >= SECURE_ITEMS or len(encoded) > SECURE_VALUE_LIMIT:
                raise StorageError("QUOTA_EXCEEDED")
        elif total + size > DEVICE_LIMIT:
            raise StorageError("QUOTA_EXCEEDED")
        nonce = os.urandom(12)
        payload = nonce + self.encryption.encrypt(nonce, encoded, ":".join(identity).encode())
        connection.execute("INSERT INTO entries VALUES (?, ?, ?, ?, ?) ON CONFLICT(scope, kind, id) "
                           "DO UPDATE SET payload = excluded.payload, size = excluded.size", (*identity, payload, size))
