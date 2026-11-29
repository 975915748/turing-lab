from __future__ import annotations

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
