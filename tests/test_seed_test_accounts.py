from __future__ import annotations

import os
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest

from app import db_open, seed_admin, user_uid
from tools import seed_test_accounts as seeder


ADMIN_PASSWORD = "LocalAdminPass123!"
PLAYER_PASSWORD = "LocalPlayerPass123!"


def make_test_database(path):
    assert seed_admin(path, "qa_admin", "测试管理员", ADMIN_PASSWORD)
    with db_open(path) as db:
        row = db.execute(
            "SELECT id FROM users WHERE is_admin=1 AND deleted_at IS NULL"
        ).fetchone()
    return user_uid(row["id"])


def test_seeder_creates_accounts_and_friendships_idempotently(tmp_path):
    path = tmp_path / "turing-test.sqlite3"
    admin_uid = make_test_database(path)

    first = seeder.seed_test_accounts(
        path,
        admin_uid=admin_uid,
        count=3,
        prefix="qa_player",
        display_prefix="验收玩家",
        password=PLAYER_PASSWORD,
    )
    assert len(first) == 4  # one ordinary room owner plus three players
    assert first[0]["role"] == "测试房主"
    assert first[0]["username"] == "qa_player_host"
    assert all(item["created"] for item in first)
    assert all(item["friendship"] == "已建立" for item in first[1:])

    with db_open(path) as db:
        assert db.execute(
            "SELECT COUNT(*) FROM users WHERE is_admin=0 AND deleted_at IS NULL"
        ).fetchone()[0] == 4
        assert db.execute("SELECT COUNT(*) FROM friendships").fetchone()[0] == 3
        assert db.execute("SELECT COUNT(*) FROM friend_requests WHERE status='accepted'").fetchone()[0] == 3
        assert db.execute("SELECT COUNT(*) FROM dm_conversations").fetchone()[0] == 3
        assert db.execute("SELECT COUNT(*) FROM friend_notes").fetchone()[0] == 6
        assert db.execute("SELECT COUNT(*) FROM qa_seeded_accounts").fetchone()[0] == 4

    second = seeder.seed_test_accounts(
        path,
        admin_uid=admin_uid,
        count=3,
        prefix="qa_player",
        display_prefix="验收玩家",
        password=PLAYER_PASSWORD,
    )
    assert [item["uid"] for item in first] == [item["uid"] for item in second]
    assert all(not item["created"] for item in second)
    assert second[0]["friendship"] == "房主"
    assert all(item["friendship"] == "已存在" for item in second[1:])

    with db_open(path) as db:
        assert db.execute(
            "SELECT COUNT(*) FROM users WHERE is_admin=0 AND deleted_at IS NULL"
        ).fetchone()[0] == 4
        assert db.execute("SELECT COUNT(*) FROM friendships").fetchone()[0] == 3


def test_seeder_does_not_reset_existing_test_password(tmp_path):
    path = tmp_path / "turing-test.sqlite3"
    admin_uid = make_test_database(path)
    seeder.seed_test_accounts(
        path,
        admin_uid=admin_uid,
        count=1,
        prefix="qa_player",
        password=PLAYER_PASSWORD,
    )

    with pytest.raises(ValueError, match="不会重置账号密码"):
        seeder.seed_test_accounts(
            path,
            admin_uid=admin_uid,
            count=1,
            prefix="qa_player",
            password="A-different-password-123",
        )

    with db_open(path) as db:
        assert db.execute(
            "SELECT COUNT(*) FROM users WHERE is_admin=0 AND deleted_at IS NULL"
        ).fetchone()[0] == 2


def test_seeder_refuses_database_with_unmanaged_accounts(tmp_path):
    path = tmp_path / "turing-test.sqlite3"
    admin_uid = make_test_database(path)
    from app import hash_password, utcnow

    with db_open(path) as db:
        db.execute(
            "INSERT INTO users(username,display_name,pw_hash,is_admin,created_at) VALUES(?,?,?,?,?)",
            ("manual_user", "手工账号", hash_password(PLAYER_PASSWORD), 0, utcnow()),
        )

    with pytest.raises(ValueError, match="已有普通账号"):
        seeder.seed_test_accounts(
            path,
            admin_uid=admin_uid,
            count=1,
            prefix="qa_player",
            password=PLAYER_PASSWORD,
        )


def test_cleanup_soft_deletes_only_script_created_accounts(tmp_path):
    path = tmp_path / "turing-test.sqlite3"
    admin_uid = make_test_database(path)
    records = seeder.seed_test_accounts(
        path,
        admin_uid=admin_uid,
        count=2,
        prefix="qa_player",
        password=PLAYER_PASSWORD,
    )

    deleted = seeder.cleanup_seeded_accounts(
        path,
        admin_uid=admin_uid,
        admin_password=ADMIN_PASSWORD,
        prefix="qa_player",
    )
    assert deleted == 3  # the room owner and two players

    with db_open(path) as db:
        assert db.execute(
            "SELECT COUNT(*) FROM users WHERE is_admin=0 AND deleted_at IS NULL"
        ).fetchone()[0] == 0
        assert db.execute("SELECT COUNT(*) FROM friendships").fetchone()[0] == 0
        assert db.execute("SELECT COUNT(*) FROM qa_seeded_accounts").fetchone()[0] == 0
        for item in records:
            user_id = int(item["uid"][2:])
            row = db.execute("SELECT deleted_at,pw_hash FROM users WHERE id=?", (user_id,)).fetchone()
            assert row["deleted_at"] is not None
            assert row["pw_hash"] == ""


def test_database_path_guard_requires_local_test_target(tmp_path, monkeypatch):
    monkeypatch.setattr(seeder, "DATABASE", tmp_path / "data" / "game.sqlite3")

    with pytest.raises(ValueError, match="--confirm-local"):
        seeder.validate_database_path(
            tmp_path / "turing-test.sqlite3",
            confirm_local=False,
            environ={},
        )
    with pytest.raises(ValueError, match="Railway"):
        seeder.validate_database_path(
            tmp_path / "turing-test.sqlite3",
            confirm_local=True,
            environ={"RAILWAY_ENVIRONMENT": "production"},
        )
    with pytest.raises(ValueError, match="默认数据库"):
        seeder.validate_database_path(
            tmp_path / "data" / "game.sqlite3",
            confirm_local=True,
            environ={},
        )
    with pytest.raises(ValueError, match="必须包含 test 或 qa"):
        seeder.validate_database_path(
            tmp_path / "ordinary.sqlite3",
            confirm_local=True,
            environ={},
        )


def test_cli_uses_explicit_test_db_instead_of_environment_db_path(tmp_path):
    target_db = tmp_path / "turing-test.sqlite3"
    make_test_database(target_db)

    unrelated_db = tmp_path / "unrelated.sqlite3"
    with sqlite3.connect(unrelated_db) as db:
        db.execute("CREATE TABLE sentinel(value TEXT NOT NULL)")
        db.execute("INSERT INTO sentinel(value) VALUES('must remain untouched')")

    env = os.environ.copy()
    env["DB_PATH"] = str(unrelated_db)
    for key in seeder.RAILWAY_ENV_KEYS:
        env.pop(key, None)
    env.pop("TURING_LAB_SKIP_DEFAULT_APP", None)

    result = subprocess.run(
        [
            sys.executable,
            str(Path(seeder.__file__).resolve()),
            "--db",
            str(target_db),
            "--confirm-local",
            "--cleanup",
        ],
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )

    assert result.returncode == 0, result.stderr
    assert "没有可清理的脚本创建账号" in result.stdout
    with sqlite3.connect(unrelated_db) as db:
        tables = {
            row[0]
            for row in db.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            )
        }
        assert tables == {"sentinel"}
        assert db.execute("SELECT value FROM sentinel").fetchone()[0] == "must remain untouched"


def test_cli_rejects_railway_before_importing_app_or_initializing_db(tmp_path):
    unrelated_db = tmp_path / "unrelated.sqlite3"
    with sqlite3.connect(unrelated_db) as db:
        db.execute("CREATE TABLE sentinel(value TEXT NOT NULL)")
        db.execute("INSERT INTO sentinel(value) VALUES('must remain untouched')")

    target_db = tmp_path / "turing-test.sqlite3"
    env = os.environ.copy()
    env["DB_PATH"] = str(unrelated_db)
    env["RAILWAY_ENVIRONMENT"] = "production"
    env.pop("TURING_LAB_SKIP_DEFAULT_APP", None)

    result = subprocess.run(
        [
            sys.executable,
            str(Path(seeder.__file__).resolve()),
            "--db",
            str(target_db),
            "--confirm-local",
        ],
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )

    assert result.returncode != 0
    assert "Railway" in result.stderr
    assert not target_db.exists()
    with sqlite3.connect(unrelated_db) as db:
        tables = {
            row[0]
            for row in db.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            )
        }
        assert tables == {"sentinel"}
        assert db.execute("SELECT value FROM sentinel").fetchone()[0] == "must remain untouched"


@pytest.mark.parametrize("room_status", ["finished", "closed"])
def test_cleanup_allows_historical_judge_seats_in_non_open_rooms(tmp_path, room_status):
    path = tmp_path / "turing-test.sqlite3"
    admin_uid = make_test_database(path)
    records = seeder.seed_test_accounts(
        path,
        admin_uid=admin_uid,
        count=1,
        prefix="qa_player",
        password=PLAYER_PASSWORD,
    )
    judge_id = int(records[1]["uid"][2:])
    admin_id = int(admin_uid[2:])

    with db_open(path) as db:
        room = db.execute(
            """INSERT INTO rooms(title,code,status,created_at,owner_id)
               VALUES(?,?,?,?,?)""",
            ("历史裁判席", f"history-{room_status}", room_status, "2026-11-29T00:00:00+00:00", admin_id),
        )
        room_id = room.lastrowid
        db.execute(
            """INSERT INTO room_judges(room_id,user_id,label,created_at)
               VALUES(?,?,?,?)""",
            (room_id, judge_id, "历史裁判", "2026-11-29T00:00:00+00:00"),
        )

    deleted = seeder.cleanup_seeded_accounts(
        path,
        admin_uid=admin_uid,
        admin_password=ADMIN_PASSWORD,
        prefix="qa_player",
    )

    assert deleted == 2
    with db_open(path) as db:
        user = db.execute(
            "SELECT deleted_at FROM users WHERE id=?",
            (judge_id,),
        ).fetchone()
        historical_seat = db.execute(
            "SELECT left_at FROM room_judges WHERE room_id=? AND user_id=?",
            (room_id, judge_id),
        ).fetchone()
        assert user["deleted_at"] is not None
        assert historical_seat is not None
        assert historical_seat["left_at"] is None
        assert db.execute(
            "SELECT COUNT(*) FROM qa_seeded_accounts"
        ).fetchone()[0] == 0


def test_cleanup_still_blocks_judge_seats_in_open_rooms(tmp_path):
    path = tmp_path / "turing-test.sqlite3"
    admin_uid = make_test_database(path)
    records = seeder.seed_test_accounts(
        path,
        admin_uid=admin_uid,
        count=1,
        prefix="qa_player",
        password=PLAYER_PASSWORD,
    )
    judge_id = int(records[1]["uid"][2:])
    admin_id = int(admin_uid[2:])

    with db_open(path) as db:
        room = db.execute(
            """INSERT INTO rooms(title,code,status,created_at,owner_id)
               VALUES(?,?,?,?,?)""",
            ("开放裁判席", "active-judge-room", "open", "2026-11-29T00:00:00+00:00", admin_id),
        )
        room_id = room.lastrowid
        db.execute(
            """INSERT INTO room_judges(room_id,user_id,label,created_at)
               VALUES(?,?,?,?)""",
            (room_id, judge_id, "当前裁判", "2026-11-29T00:00:00+00:00"),
        )

    with pytest.raises(ValueError, match="开放房间"):
        seeder.cleanup_seeded_accounts(
            path,
            admin_uid=admin_uid,
            admin_password=ADMIN_PASSWORD,
            prefix="qa_player",
        )
