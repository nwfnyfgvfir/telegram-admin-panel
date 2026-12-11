import base64
import hashlib
import os
from collections.abc import AsyncIterable

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi import HTTPException
from pydantic import Field, field_validator

from panel.device import validate_device_profile
from panel.http import Input


SESSION_LIMIT = 32 * 1024 * 1024
METADATA_LIMIT = 8192
BACKUP_LIMIT = SESSION_LIMIT + METADATA_LIMIT + 128
ENCODED_LIMIT = 4 * ((BACKUP_LIMIT + 2) // 3)
FORMAT = b"TGPANEL-LOGIN\x01"


class BackupCredentials(Input):
    admin_password: str = Field(min_length=1, max_length=200)
    passphrase: str = Field(min_length=12, max_length=200)


class RestoreCredentials(BackupCredentials):
    backup: str = Field(min_length=1, max_length=ENCODED_LIMIT)


class AccountSnapshot(Input):
    name: str = Field(min_length=1, max_length=90)
    grouping: str = Field(max_length=90)
    telegram_id: str = Field(pattern=r"^[1-9][0-9]{0,18}$")
    telegram_name: str | None = Field(max_length=512)
    username: str | None = Field(max_length=128)
    device: dict[str, str]
    database_key: str = Field(pattern=r"^[A-Za-z0-9_-]{43}=$")
    test_dc: bool

    @field_validator("device")
    @classmethod
    def valid_device(cls, value: dict[str, str]) -> dict[str, str]:
        return validate_device_profile(value)


async def read_limited(chunks: AsyncIterable[bytes], limit: int) -> bytes:
    content = bytearray()
    async for chunk in chunks:
        if len(content) + len(chunk) > limit:
            raise HTTPException(413, "账号登录备份超出 32 MiB 上限")
        content.extend(chunk)
    return bytes(content)


def derive_key(passphrase: str, salt: bytes) -> bytes:
    return hashlib.scrypt(passphrase.encode(), salt=salt, n=2**17, r=8, p=1, maxmem=160 * 1024 * 1024, dklen=32)


def encrypt_snapshot(snapshot: AccountSnapshot, session: bytes, passphrase: str) -> bytes:
    metadata = snapshot.model_dump_json().encode()
    header = FORMAT + os.urandom(16) + os.urandom(12)
    cipher = AESGCM(derive_key(passphrase, header[-28:-12]))
    return header + cipher.encrypt(header[-12:], len(metadata).to_bytes(4, "big") + metadata + session, header)


def decrypt_snapshot(encoded: str, passphrase: str) -> tuple[AccountSnapshot, bytes]:
    try:
        archive = base64.b64decode(encoded, validate=True)
        header_size = len(FORMAT) + 28
        if not header_size + 16 < len(archive) <= BACKUP_LIMIT or not archive.startswith(FORMAT):
            raise ValueError
        header = archive[:header_size]
        cipher = AESGCM(derive_key(passphrase, header[-28:-12]))
        plaintext = cipher.decrypt(header[-12:], archive[header_size:], header)
        metadata_size = int.from_bytes(plaintext[:4], "big")
        session = plaintext[4 + metadata_size:]
        if not 1 <= metadata_size <= METADATA_LIMIT or not 1 <= len(session) <= SESSION_LIMIT:
            raise ValueError
        metadata = AccountSnapshot.model_validate_json(plaintext[4:4 + metadata_size])
        return metadata, session
    except (InvalidTag, ValueError, UnicodeError):
        raise HTTPException(422, "备份密码不正确，或文件已损坏、格式不受支持") from None
