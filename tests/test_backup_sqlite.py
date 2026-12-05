"""Safety and recovery checks for the SQLite Backup API operator utility."""
import json
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest
from cryptography.fernet import Fernet

from scripts.backup_sqlite import (
    BackupError, create_backup, restore_to_candidate, verify_snapshot,
)


ROOT = Path(__file__).resolve().parents[1]


def make_sample_database(path: Path) -> tuple[str, bytes, sqlite3.Connection]:
    path.parent.mkdir(parents=True, exist_ok=True)
    key = Fernet.generate_key()
    fake_ciphertext = Fernet(key).encrypt(b"fake-provider-api-key-for-backup-test")
    connection = sqlite3.connect(path)
    connection.execute("PRAGMA journal_mode=WAL")
    connection.execute("PRAGMA wal_autocheckpoint=0")
    connection.execute("PRAGMA foreign_keys=ON")
    connection.executescript(
        """
        CREATE TABLE users (
            id INTEGER PRIMARY KEY,
            username TEXT NOT NULL UNIQUE
        );
        CREATE TABLE rooms (
            id INTEGER PRIMARY KEY,
            owner_id INTEGER NOT NULL REFERENCES users(id),
            title TEXT NOT NULL
        );
        CREATE TABLE account_points (
            user_id INTEGER PRIMARY KEY REFERENCES users(id),
            points TEXT NOT NULL,
            streak TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE points_ledger (
            id INTEGER PRIMARY KEY,
            room_id INTEGER NOT NULL REFERENCES rooms(id),
            user_id INTEGER NOT NULL REFERENCES users(id),
            outcome TEXT NOT NULL,
            delta TEXT NOT NULL,
            settled_at TEXT NOT NULL
        );
        CREATE TABLE model_profiles (
            id INTEGER PRIMARY KEY,
            owner_user_id INTEGER NOT NULL REFERENCES users(id),
            name TEXT NOT NULL,
            base_url TEXT NOT NULL,
            model TEXT NOT NULL,
            api_key_encrypted TEXT NOT NULL
        );
        """
    )
    connection.execute("INSERT INTO users VALUES (1, 'backup-test-user')")
    connection.execute("INSERT INTO rooms VALUES (7, 1, 'backup-test-room')")
    connection.execute("INSERT INTO account_points VALUES (1, '120', '3', '2026-12-05T00:00:00Z')")
    connection.execute(
        "INSERT INTO points_ledger VALUES (1, 7, 1, 'win', '10', '2026-12-05T00:00:00Z')"
    )
    connection.execute(
        "INSERT INTO model_profiles VALUES (9, 1, 'fake profile', 'https://example.invalid/v1', 'fake-model', ?)",
        (fake_ciphertext.decode("ascii"),),
    )
    connection.commit()
    return str(path), fake_ciphertext, connection


def check_integrity(path: Path) -> None:
    with sqlite3.connect(path) as connection:
        assert connection.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert connection.execute("PRAGMA foreign_key_check").fetchall() == []


def test_backup_api_captures_wal_and_restores_representative_records(tmp_path):
    source_dir = tmp_path / "production-like-data"
    output_dir = tmp_path / "independent-backups"
    source, fake_ciphertext, writer = make_sample_database(source_dir / "game.sqlite3")
    source_path = Path(source)

    # Keep the writer open and WAL uncheckpointed to exercise a live database.
    assert Path(str(source_path) + "-wal").exists()
    assert Path(str(source_path) + "-wal").stat().st_size > 0

    result = create_backup(source_path, output_dir)
    backup_path = Path(result.path)
    assert backup_path.is_file()
    assert backup_path.parent == output_dir.resolve()
    assert result.integrity_check == "ok"
    assert result.foreign_key_violations == 0
    assert result.table_count == 5
    assert result.database_size_bytes > 0
    assert result.file_size_bytes > 0
    check_integrity(backup_path)

    restored_path = tmp_path / "restore-target" / "game.sqlite3"
    restored = restore_to_candidate(backup_path, restored_path)
    assert restored.integrity_check == "ok"
    assert verify_snapshot(restored_path).sha256 == restored.sha256
    check_integrity(restored_path)

    with sqlite3.connect(restored_path) as restored:
        assert restored.execute("SELECT username FROM users WHERE id=1").fetchone()[0] == "backup-test-user"
        assert restored.execute("SELECT title FROM rooms WHERE id=7").fetchone()[0] == "backup-test-room"
        assert restored.execute("SELECT points, streak FROM account_points WHERE user_id=1").fetchone() == ("120", "3")
        assert restored.execute("SELECT delta FROM points_ledger WHERE id=1").fetchone()[0] == "10"
        encrypted = restored.execute("SELECT api_key_encrypted FROM model_profiles WHERE id=9").fetchone()[0]
    assert encrypted.encode("ascii") == fake_ciphertext
    assert b"fake-provider-api-key-for-backup-test" not in encrypted.encode("ascii")
    writer.close()


def test_backup_refuses_same_or_nested_source_directory(tmp_path):
    source, _, writer = make_sample_database(tmp_path / "data" / "game.sqlite3")
    with pytest.raises(BackupError, match="separate directory trees"):
        create_backup(source, tmp_path / "data")
    with pytest.raises(BackupError, match="separate directory trees"):
        create_backup(source, tmp_path / "data" / "nested-backups")
    writer.close()


def test_backup_creates_unique_files_without_overwriting_previous_backup(tmp_path):
    source, _, writer = make_sample_database(tmp_path / "data" / "game.sqlite3")
    output_dir = tmp_path / "backup-target"
    first = create_backup(source, output_dir)
    first_content = Path(first.path).read_bytes()
    second = create_backup(source, output_dir)
    assert first.path != second.path
    assert Path(first.path).read_bytes() == first_content
    assert Path(second.path).is_file()
    writer.close()


def test_backup_rejects_missing_or_empty_source(tmp_path):
    with pytest.raises(BackupError, match="does not exist"):
        create_backup(tmp_path / "missing.sqlite3", tmp_path / "backups")
    empty = tmp_path / "empty.sqlite3"
    empty.touch()
    with pytest.raises(BackupError, match="is empty"):
        create_backup(empty, tmp_path / "other-backups")


def test_backup_rejects_foreign_key_violations_and_removes_partial_file(tmp_path):
    source = tmp_path / "data" / "broken.sqlite3"
    source.parent.mkdir()
    with sqlite3.connect(source) as connection:
        connection.execute("PRAGMA foreign_keys=OFF")
        connection.executescript(
            "CREATE TABLE parent(id INTEGER PRIMARY KEY);"
            "CREATE TABLE child(parent_id INTEGER REFERENCES parent(id));"
            "INSERT INTO child VALUES (404);"
        )
    output_dir = tmp_path / "backups"
    with pytest.raises(BackupError, match="foreign-key violation"):
        create_backup(source, output_dir)
    assert list(output_dir.glob("*.sqlite3")) == []


def test_cli_emits_only_non_sensitive_backup_metadata(tmp_path):
    source, _, writer = make_sample_database(tmp_path / "data" / "game.sqlite3")
    output_dir = tmp_path / "backups"
    completed = subprocess.run(
        [
            sys.executable,
            str(ROOT / "scripts" / "backup_sqlite.py"),
            "backup",
            "--source", source,
            "--output-dir", str(output_dir),
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert completed.returncode == 0, completed.stderr
    report = json.loads(completed.stdout)
    assert report["integrity_check"] == "ok"
    assert report["foreign_key_violations"] == 0
    assert "fake-provider-api-key-for-backup-test" not in completed.stdout
    assert "fake-provider-api-key-for-backup-test" not in completed.stderr

    backup_path = json.loads(completed.stdout)["path"]
    verified = subprocess.run(
        [sys.executable, str(ROOT / "scripts" / "backup_sqlite.py"),
         "verify", "--source", backup_path],
        check=False, capture_output=True, text=True,
    )
    assert verified.returncode == 0, verified.stderr
    assert json.loads(verified.stdout)["integrity_check"] == "ok"

    restored_path = tmp_path / "cli-restore" / "game.sqlite3"
    restored = subprocess.run(
        [sys.executable, str(ROOT / "scripts" / "backup_sqlite.py"),
         "restore", "--source", backup_path, "--destination", str(restored_path)],
        check=False, capture_output=True, text=True,
    )
    assert restored.returncode == 0, restored.stderr
    assert json.loads(restored.stdout)["integrity_check"] == "ok"
    writer.close()


def test_restore_refuses_to_overwrite_existing_file(tmp_path):
    source, _, writer = make_sample_database(tmp_path / "data" / "game.sqlite3")
    backup = create_backup(source, tmp_path / "backups")
    destination = tmp_path / "restore" / "game.sqlite3"
    destination.parent.mkdir()
    destination.write_text("keep-existing-file", encoding="utf-8")
    with pytest.raises(BackupError, match="Refusing to overwrite"):
        restore_to_candidate(backup.path, destination)
    assert destination.read_text(encoding="utf-8") == "keep-existing-file"
    writer.close()


def test_application_database_backup_restores_login_room_points_and_fake_credential(tmp_path, monkeypatch):
    """Exercise the real app schema and startup against a restored test database."""
    import app as app_module
    from app import create_app, db_open, seed_admin
    from fastapi.testclient import TestClient
    from model_api import decrypt_api_key

    fake_api_key = "sk-fake-backup-recovery-test-key"
    monkeypatch.setenv("MODEL_CREDENTIAL_KEY", Fernet.generate_key().decode("ascii"))
    monkeypatch.setattr(app_module, "validate_base_url", lambda value: value.strip().rstrip("/"))
    source = tmp_path / "production-like" / "game.sqlite3"
    seed_admin(source, "backup_admin", "备份演练管理员", "backup-admin-password")

    def post(client, route, body):
        me = client.get("/api/me")
        token = me.json()["user"]["csrf"] if me.status_code == 200 else None
        response = client.post(
            route,
            json=body,
            headers={"X-CSRF-Token": token} if token else {},
        )
        assert response.status_code == 200, (route, response.status_code, response.text)
        return response.json()

    with TestClient(create_app(source)) as client:
        post(client, "/api/login", {
            "username": "backup_admin", "password": "backup-admin-password",
        })
        room = post(client, "/api/rooms", {"title": "备份恢复演练房间"})
        profile = post(client, "/api/me/models", {
            "name": "仅供测试的虚构模型",
            "base_url": "https://api.example.invalid/v1",
            "model": "fake-backup-model",
            "api_key": fake_api_key,
            "temperature": 0.2,
            "max_tokens": 128,
            "timeout_seconds": 15,
        })
        user_id = client.get("/api/me").json()["user"]["id"]
        with db_open(source) as db:
            db.execute(
                """INSERT INTO account_points(user_id,points,streak,updated_at)
                   VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET
                   points=excluded.points,streak=excluded.streak,updated_at=excluded.updated_at""",
                (user_id, "75", "2", "2026-12-05T00:00:00Z"),
            )
            db.execute(
                """INSERT INTO points_ledger(
                    room_id,match_number,user_id,outcome,delta,points_after,streak_after,settled_at
                ) VALUES(?,?,?,?,?,?,?,?)""",
                (room["room_id"], 1, user_id, "win", "10", "75", "2", "2026-12-05T00:00:00Z"),
            )
            encrypted = db.execute(
                "SELECT api_key_encrypted FROM model_profiles WHERE id=?", (profile["id"],)
            ).fetchone()["api_key_encrypted"]
        assert decrypt_api_key(encrypted) == fake_api_key
        backup = create_backup(source, tmp_path / "independent-backups")
        restored_path = tmp_path / "restored" / "game.sqlite3"
        restored = restore_to_candidate(backup.path, restored_path)
        assert restored.integrity_check == "ok"

    # Starting the matching app against the restored candidate proves the schema is usable.
    with TestClient(create_app(restored_path)) as restored_client:
        assert restored_client.get("/api/health").json() == {"ok": True}
        post(restored_client, "/api/login", {
            "username": "backup_admin", "password": "backup-admin-password",
        })
        assert restored_client.get(f"/api/rooms/{room['room_id']}").status_code == 200
        restored_user_id = restored_client.get("/api/me").json()["user"]["id"]
        with db_open(restored_path) as db:
            points = db.execute(
                "SELECT points,streak FROM account_points WHERE user_id=?",
                (restored_user_id,),
            ).fetchone()
            ledger = db.execute(
                "SELECT delta FROM points_ledger WHERE room_id=? AND user_id=?",
                (room["room_id"], restored_user_id),
            ).fetchone()
            encrypted = db.execute(
                "SELECT api_key_encrypted FROM model_profiles WHERE id=?", (profile["id"],)
            ).fetchone()["api_key_encrypted"]
        assert tuple(points) == ("75", "2")
        assert ledger["delta"] == "10"
        assert decrypt_api_key(encrypted) == fake_api_key
