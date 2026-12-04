#!/usr/bin/env python3
"""Create, verify, and stage restoration of consistent SQLite snapshots.

All database copies use SQLite's Backup API, including committed WAL contents.
The tool never overwrites a destination and never uploads or deletes backups.
Operators remain responsible for choosing encrypted, independent storage and
for authorizing any production restore.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import secrets
import sqlite3
import sys
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path


class BackupError(RuntimeError):
    """Raised when a safe, verified SQLite snapshot cannot be produced."""


@dataclass(frozen=True)
class SnapshotResult:
    path: str
    database_size_bytes: int
    file_size_bytes: int
    table_count: int
    integrity_check: str
    foreign_key_violations: int
    sha256: str


def _resolved_file(path: Path, description: str) -> Path:
    try:
        resolved = path.expanduser().resolve()
        if not resolved.exists() or not resolved.is_file():
            raise BackupError(f"{description} does not exist or is not a file: {resolved}")
        if resolved.stat().st_size <= 0:
            raise BackupError(f"{description} is empty: {resolved}")
        return resolved
    except OSError as exc:
        raise BackupError(f"Cannot access {description}: {exc}") from exc


def _ensure_disjoint_directories(source: Path, destination: Path) -> None:
    source_dir = source.parent.resolve()
    destination_dir = destination.resolve()
    if (
        source_dir == destination_dir
        or source_dir in destination_dir.parents
        or destination_dir in source_dir.parents
    ):
        raise BackupError(
            "Source and destination must be in separate directory trees. "
            "A same-directory migration copy is not an independent backup."
        )


def _connect_read_only(path: Path) -> sqlite3.Connection:
    # URI mode=ro prevents a typo from silently creating a new source database.
    return sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True, timeout=30)


def _reserve_file(path: Path) -> None:
    try:
        descriptor = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError as exc:
        raise BackupError(f"Refusing to overwrite an existing destination: {path}") from exc
    except OSError as exc:
        raise BackupError(f"Cannot create destination file: {exc}") from exc
    else:
        os.close(descriptor)
        try:
            path.chmod(0o600)
        except OSError:
            # Exclusive creation mode is the primary permission guard.
            pass


def _unique_backup_path(source: Path, output_dir: Path) -> Path:
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    for _ in range(5):
        candidate = output_dir / (
            f"{source.stem}.backup-{stamp}-{secrets.token_hex(4)}.sqlite3"
        )
        try:
            _reserve_file(candidate)
            return candidate
        except BackupError as exc:
            if candidate.exists():
                continue
            raise exc
    raise BackupError("Could not reserve a unique backup filename.")


def _verify_sqlite(path: Path) -> tuple[int, int, str, int]:
    connection = None
    try:
        connection = _connect_read_only(path)
        integrity_rows = [row[0] for row in connection.execute("PRAGMA integrity_check")]
        if integrity_rows != ["ok"]:
            raise BackupError("SQLite integrity_check did not return 'ok'.")
        foreign_key_violations = list(connection.execute("PRAGMA foreign_key_check"))
        if foreign_key_violations:
            raise BackupError(
                f"SQLite snapshot contains {len(foreign_key_violations)} foreign-key violation(s)."
            )
        table_count = connection.execute(
            "SELECT COUNT(*) FROM sqlite_master "
            "WHERE type='table' AND name NOT LIKE 'sqlite_%'"
        ).fetchone()[0]
        page_count = connection.execute("PRAGMA page_count").fetchone()[0]
        page_size = connection.execute("PRAGMA page_size").fetchone()[0]
        return int(table_count), int(page_count * page_size), "ok", 0
    except sqlite3.Error as exc:
        raise BackupError(f"Cannot verify SQLite snapshot: {exc}") from exc
    finally:
        if connection is not None:
            connection.close()


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    try:
        with path.open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(chunk)
    except OSError as exc:
        raise BackupError(f"Cannot calculate snapshot SHA-256: {exc}") from exc
    return digest.hexdigest()


def verify_snapshot(path: str | Path) -> SnapshotResult:
    """Verify a closed SQLite snapshot without changing it."""
    snapshot = _resolved_file(Path(path), "SQLite snapshot")
    table_count, database_size, integrity, foreign_key_violations = _verify_sqlite(snapshot)
    return SnapshotResult(
        path=str(snapshot),
        database_size_bytes=database_size,
        file_size_bytes=snapshot.stat().st_size,
        table_count=table_count,
        integrity_check=integrity,
        foreign_key_violations=foreign_key_violations,
        sha256=_sha256(snapshot),
    )


def _copy_with_backup_api(source: Path, destination: Path) -> SnapshotResult:
    source_connection = None
    destination_connection = None
    try:
        source_connection = _connect_read_only(source)
        destination_connection = sqlite3.connect(str(destination), timeout=30)
        source_connection.backup(destination_connection, pages=256, sleep=0.05)
        destination_connection.commit()
        destination_connection.close()
        destination_connection = None
        return verify_snapshot(destination)
    except BackupError:
        if destination_connection is not None:
            destination_connection.close()
            destination_connection = None
        destination.unlink(missing_ok=True)
        raise
    except (OSError, sqlite3.Error) as exc:
        if destination_connection is not None:
            destination_connection.close()
            destination_connection = None
        destination.unlink(missing_ok=True)
        raise BackupError(f"SQLite Backup API operation failed: {exc}") from exc
    finally:
        if destination_connection is not None:
            destination_connection.close()
        if source_connection is not None:
            source_connection.close()


def create_backup(source_path: str | Path, output_dir: str | Path) -> SnapshotResult:
    """Back up a live SQLite database consistently into a separate directory."""
    source = _resolved_file(Path(source_path), "Source database")
    destination_dir = Path(output_dir).expanduser().resolve()
    _ensure_disjoint_directories(source, destination_dir)
    try:
        destination_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    except OSError as exc:
        raise BackupError(f"Cannot prepare backup destination directory: {exc}") from exc
    if not destination_dir.is_dir():
        raise BackupError(f"Backup destination is not a directory: {destination_dir}")
    backup_path = _unique_backup_path(source, destination_dir)
    try:
        return _copy_with_backup_api(source, backup_path)
    except Exception:
        backup_path.unlink(missing_ok=True)
        raise


def restore_to_candidate(backup_path: str | Path, destination_path: str | Path) -> SnapshotResult:
    """Restore to a new candidate file; never replace the active database."""
    source = _resolved_file(Path(backup_path), "Backup file")
    destination = Path(destination_path).expanduser().resolve()
    if destination.exists():
        raise BackupError(f"Refusing to overwrite an existing restore target: {destination}")
    if destination == source:
        raise BackupError("Restore source and destination must be different files.")
    _ensure_disjoint_directories(source, destination.parent)
    try:
        destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    except OSError as exc:
        raise BackupError(f"Cannot prepare restore directory: {exc}") from exc
    _reserve_file(destination)
    try:
        verify_snapshot(source)
        return _copy_with_backup_api(source, destination)
    except Exception:
        destination.unlink(missing_ok=True)
        raise


def _print_result(result: SnapshotResult) -> None:
    print(json.dumps(asdict(result), ensure_ascii=False, sort_keys=True))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Create, verify, or stage restoration of a consistent SQLite snapshot."
    )
    commands = parser.add_subparsers(dest="command", required=True)

    backup_parser = commands.add_parser("backup", help="Back up a live SQLite database")
    backup_parser.add_argument("--source", required=True, type=Path)
    backup_parser.add_argument("--output-dir", required=True, type=Path)

    verify_parser = commands.add_parser("verify", help="Verify a closed SQLite snapshot")
    verify_parser.add_argument("--source", required=True, type=Path)

    restore_parser = commands.add_parser(
        "restore", help="Restore a backup to a new candidate path without overwriting"
    )
    restore_parser.add_argument("--source", required=True, type=Path)
    restore_parser.add_argument("--destination", required=True, type=Path)

    args = parser.parse_args(argv)
    try:
        if args.command == "backup":
            result = create_backup(args.source, args.output_dir)
        elif args.command == "verify":
            result = verify_snapshot(args.source)
        else:
            result = restore_to_candidate(args.source, args.destination)
    except BackupError as exc:
        print(f"SQLite snapshot operation failed: {exc}", file=sys.stderr)
        return 2
    _print_result(result)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
