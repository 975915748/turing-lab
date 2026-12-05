"""One-time account recovery credentials and bounded reset-attempt limits."""
from __future__ import annotations

import hashlib
import re
import secrets
from datetime import datetime, timedelta, timezone


RECOVERY_CODE_BYTES = 32
RECOVERY_WINDOW = timedelta(minutes=15)
UID_REQUEST_LIMIT = 10
IP_REQUEST_LIMIT = 40
UID_FAILURE_LIMIT = 5
IP_FAILURE_LIMIT = 20


def generate_recovery_code() -> tuple[str, str]:
    """Return the normalized 256-bit secret and its human-readable grouped form."""
    raw = secrets.token_hex(RECOVERY_CODE_BYTES)
    grouped = "-".join(raw[index:index + 8] for index in range(0, len(raw), 8))
    return raw, grouped


def normalize_recovery_code(value: str) -> str | None:
    """Accept the displayed grouping or pasted whitespace, never a partial code."""
    if not isinstance(value, str) or len(value) > 100:
        return None
    compact = "".join(value.split()).replace("-", "").lower()
    if not re.fullmatch(r"[0-9a-f]{64}", compact):
        return None
    return compact


def recovery_code_digest(user_id: int, normalized_code: str) -> str:
    """Bind the high-entropy secret to one account and one protocol version."""
    payload = (
        b"turing-lab/account-recovery/v1\0"
        + str(int(user_id)).encode("ascii")
        + b"\0"
        + normalized_code.encode("ascii")
    )
    return hashlib.sha256(payload).hexdigest()


def _identity_hash(scope: str, value: str) -> str:
    return hashlib.sha256(
        f"turing-lab/account-recovery-rate/v1:{scope}:{value}".encode("utf-8")
    ).hexdigest()


def _rate_identities(uid: str | None, client_ip: str):
    identities = []
    if uid is not None:
        identities.append(("uid", _identity_hash("uid", uid), UID_REQUEST_LIMIT, UID_FAILURE_LIMIT))
    identities.append(("ip", _identity_hash("ip", client_ip or "unknown"), IP_REQUEST_LIMIT, IP_FAILURE_LIMIT))
    return tuple(identities)


def reserve_recovery_attempt(db, uid: str | None, client_ip: str, now: datetime | None = None) -> bool:
    """Count every reset request and reject bounded per-UID or per-source bursts."""
    now = now or datetime.now(timezone.utc)
    cutoff = now - RECOVERY_WINDOW
    stamp = now.isoformat(timespec="seconds")
    cutoff_text = cutoff.isoformat(timespec="seconds")
    db.execute(
        "DELETE FROM account_recovery_attempts WHERE window_started_at<=?",
        (cutoff_text,),
    )
    identities = _rate_identities(uid, client_ip)
    rows = {}
    for scope, identity_hash, request_limit, failure_limit in identities:
        row = db.execute(
            "SELECT request_count,failure_count FROM account_recovery_attempts "
            "WHERE scope=? AND identity_hash=?",
            (scope, identity_hash),
        ).fetchone()
        rows[scope] = row
        if row and (
            int(row["request_count"]) >= request_limit
            or int(row["failure_count"]) >= failure_limit
        ):
            return False

    for scope, identity_hash, _request_limit, _failure_limit in identities:
        if rows[scope]:
            db.execute(
                "UPDATE account_recovery_attempts SET request_count=request_count+1 "
                "WHERE scope=? AND identity_hash=?",
                (scope, identity_hash),
            )
        else:
            db.execute(
                "INSERT INTO account_recovery_attempts"
                "(scope,identity_hash,window_started_at,request_count,failure_count) "
                "VALUES(?,?,?,1,0)",
                (scope, identity_hash, stamp),
            )
    return True


def record_recovery_failure(db, uid: str | None, client_ip: str, now: datetime | None = None) -> None:
    """Count a failed credential check; expired windows start over, not permanent locks."""
    now = now or datetime.now(timezone.utc)
    cutoff = now - RECOVERY_WINDOW
    stamp = now.isoformat(timespec="seconds")
    for scope, identity_hash, _request_limit, _failure_limit in _rate_identities(uid, client_ip):
        row = db.execute(
            "SELECT window_started_at FROM account_recovery_attempts "
            "WHERE scope=? AND identity_hash=?",
            (scope, identity_hash),
        ).fetchone()
        active = False
        if row:
            try:
                active = datetime.fromisoformat(row["window_started_at"]) > cutoff
            except (TypeError, ValueError):
                active = False
        if active:
            db.execute(
                "UPDATE account_recovery_attempts SET failure_count=failure_count+1 "
                "WHERE scope=? AND identity_hash=?",
                (scope, identity_hash),
            )
        else:
            db.execute(
                "INSERT INTO account_recovery_attempts"
                "(scope,identity_hash,window_started_at,request_count,failure_count) "
                "VALUES(?,?,?,1,1) "
                "ON CONFLICT(scope,identity_hash) DO UPDATE SET "
                "window_started_at=excluded.window_started_at,request_count=1,failure_count=1",
                (scope, identity_hash, stamp),
            )
