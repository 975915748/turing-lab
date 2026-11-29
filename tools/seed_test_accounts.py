#!/usr/bin/env python3
"""Create disposable manual-QA accounts in a local Turing Lab SQLite database.

The script requires an explicitly named test database and an explicit local
confirmation. It never uses DB_PATH implicitly.
"""
from __future__ import annotations

import argparse
import csv
import getpass
import os
import re
import sqlite3
import sys
from contextlib import contextmanager
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

# Keep this value local: importing app.py normally constructs its module-level
# FastAPI app and initializes DB_PATH before this script can validate --db.
DATABASE = ROOT / "data" / "game.sqlite3"
_APP_MODULE = None


def _load_app_helpers():
    """Import app helpers without constructing the module-level default app."""
    global _APP_MODULE
    global db_open, hash_password, init_db, seed_admin, user_uid, utcnow, verify_password

    if _APP_MODULE is not None:
        return _APP_MODULE

    flag = "TURING_LAB_SKIP_DEFAULT_APP"
    previous = os.environ.get(flag)
    os.environ[flag] = "1"
    try:
        import app as app_module
    finally:
        if previous is None:
            os.environ.pop(flag, None)
        else:
            os.environ[flag] = previous

    _APP_MODULE = app_module
    for name in ("db_open", "hash_password", "init_db", "seed_admin", "user_uid", "utcnow", "verify_password"):
        globals()[name] = getattr(app_module, name)
    return _APP_MODULE


MAX_ACCOUNTS = 20
DEFAULT_PREFIX = "qa_player"
MARKER_TABLE = "qa_seeded_accounts"
RAILWAY_ENV_KEYS = (
    "RAILWAY_ENVIRONMENT",
    "RAILWAY_PROJECT_ID",
    "RAILWAY_SERVICE_ID",
    "RAILWAY_DEPLOYMENT_ID",
)


@contextmanager
def _database(path: Path):
    _load_app_helpers()
    db = db_open(path)
    try:
        db.execute("BEGIN IMMEDIATE")
        yield db
        db.commit()
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


def validate_database_path(
    raw_path: str | Path,
    *,
    confirm_local: bool,
    environ: dict[str, str] | None = None,
) -> Path:
    """Reject the app's default DB, Railway environments, and ambiguous paths."""
    env = os.environ if environ is None else environ
    if not confirm_local:
        raise ValueError("必须显式添加 --confirm-local，确认目标是本地测试数据库。")
    if any(env.get(key) for key in RAILWAY_ENV_KEYS):
        raise ValueError("检测到 Railway 运行环境，拒绝执行测试账号初始化。请在本地项目目录运行。")

    path = Path(raw_path).expanduser().resolve()
    if path == Path(DATABASE).resolve() or path.name.lower() == "game.sqlite3":
        raise ValueError("拒绝使用应用默认数据库 data/game.sqlite3；请新建独立的 *test*.sqlite3 或 *qa*.sqlite3。")
    if not any(token in path.stem.lower() for token in ("test", "qa")):
        raise ValueError("数据库文件名必须包含 test 或 qa，例如 data/turing-test.sqlite3。")
    if str(path).startswith("\\\\"):
        raise ValueError("不接受 UNC 网络路径；请使用本机磁盘上的 SQLite 文件。")
    return path


def _ensure_app_database(path: Path) -> None:
    _load_app_helpers()
    if path.exists() and path.stat().st_size > 0:
        try:
            raw = sqlite3.connect(str(path))
            try:
                tables = {
                    row[0]
                    for row in raw.execute("SELECT name FROM sqlite_master WHERE type='table'")
                }
                if tables and not {"users", "rooms"}.issubset(tables):
                    raise ValueError("目标 SQLite 文件不是图灵实验室数据库；为避免误写，已停止。")
                if {"users", "rooms"}.issubset(tables):
                    user_columns = {row[1] for row in raw.execute("PRAGMA table_info(users)")}
                    deleted_filter = " AND u.deleted_at IS NULL" if "deleted_at" in user_columns else ""
                    if MARKER_TABLE in tables:
                        unmanaged = raw.execute(
                            f"""SELECT COUNT(*) FROM users u
                                WHERE u.is_admin=0{deleted_filter}
                                  AND NOT EXISTS (
                                      SELECT 1 FROM {MARKER_TABLE} q WHERE q.user_id=u.id
                                  )"""
                        ).fetchone()[0]
                        if unmanaged:
                            raise ValueError(
                                f"数据库中存在 {unmanaged} 个非本脚本创建的普通账号。请使用独立测试数据库。"
                            )
                    else:
                        normal_users = raw.execute(
                            f"SELECT COUNT(*) FROM users u WHERE u.is_admin=0{deleted_filter}"
                        ).fetchone()[0]
                        rooms = raw.execute("SELECT COUNT(*) FROM rooms").fetchone()[0]
                        if normal_users or rooms:
                            raise ValueError(
                                "目标数据库已有普通账号或房间，不是空白测试库。请新建独立测试数据库，避免混入真实数据。"
                            )
            finally:
                raw.close()
        except sqlite3.DatabaseError as exc:
            raise ValueError(f"目标文件不是可读取的 SQLite 数据库：{path}") from exc

    path.parent.mkdir(parents=True, exist_ok=True)
    init_db(path)


def _ensure_isolated_database(db) -> None:
    tables = {
        row["name"]
        for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")
    }
    if MARKER_TABLE in tables:
        unmanaged = db.execute(
            f"""SELECT COUNT(*) FROM users u
                WHERE u.is_admin=0 AND u.deleted_at IS NULL
                  AND NOT EXISTS (
                      SELECT 1 FROM {MARKER_TABLE} q WHERE q.user_id=u.id
                  )"""
        ).fetchone()[0]
        if unmanaged:
            raise ValueError(
                f"数据库中存在 {unmanaged} 个非本脚本创建的普通账号。请使用全新的独立测试数据库。"
            )
        return

    normal_users = db.execute(
        "SELECT COUNT(*) FROM users WHERE is_admin=0 AND deleted_at IS NULL"
    ).fetchone()[0]
    rooms = db.execute("SELECT COUNT(*) FROM rooms").fetchone()[0]
    if normal_users or rooms:
        raise ValueError(
            "目标数据库不是空白测试库（已有普通账号或房间）。请新建独立测试数据库，避免混入真实数据。"
        )


def _ensure_marker_table(db) -> None:
    db.execute(
        f"""CREATE TABLE IF NOT EXISTS {MARKER_TABLE} (
            user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
            batch_key TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            original_username TEXT NOT NULL,
            created_at TEXT NOT NULL,
            UNIQUE(batch_key, ordinal)
        )"""
    )


def _find_admin(db, admin_uid: str | None = None):
    _load_app_helpers()
    if admin_uid:
        normalized = admin_uid.strip().upper()
        if not re.fullmatch(r"TL[0-9]{8,19}", normalized):
            raise ValueError("管理员 UID 格式不正确。")
        user_id = int(normalized[2:])
        if user_uid(user_id) != normalized:
            raise ValueError("管理员 UID 格式不正确。")
        row = db.execute(
            "SELECT * FROM users WHERE id=? AND is_admin=1 AND deleted_at IS NULL",
            (user_id,),
        ).fetchone()
        if not row:
            raise ValueError(f"{normalized} 不是可用的管理员账号。")
        return row

    return db.execute(
        "SELECT * FROM users WHERE is_admin=1 AND deleted_at IS NULL ORDER BY id LIMIT 1"
    ).fetchone()


def _ensure_admin(path: Path, admin_uid: str | None, default_username: str, default_display: str):
    _load_app_helpers()
    with _database(path) as db:
        admin = _find_admin(db, admin_uid)
        if admin:
            return dict(admin)
        any_admin = db.execute("SELECT COUNT(*) FROM users WHERE is_admin=1").fetchone()[0]

    if admin_uid:
        raise ValueError(f"找不到可用的管理员账号：{admin_uid}")
    if any_admin:
        raise ValueError("数据库中的管理员账号均已停用，不能自动覆盖或重建；请检查测试数据库。")

    print("当前测试数据库没有管理员，需要创建一个初始测试管理员。")
    username = input(f"管理员登录名 [{default_username}]: ").strip() or default_username
    display_name = input(f"管理员显示名 [{default_display}]: ").strip() or default_display
    password = getpass.getpass("设置管理员密码（至少 12 位）: ")
    confirmation = getpass.getpass("再次输入管理员密码: ")
    if password != confirmation:
        raise ValueError("两次输入的管理员密码不一致。")
    if not 12 <= len(password) <= 200:
        raise ValueError("初始管理员密码须为 12～200 位。")
    if not re.fullmatch(r"[A-Za-z0-9_]{3,30}", username):
        raise ValueError("管理员登录名须为 3～30 位英文、数字或下划线。")
    if not 1 <= len(display_name) <= 40:
        raise ValueError("管理员显示名须为 1～40 个字符。")
    if not seed_admin(path, username, display_name, password):
        raise ValueError("创建初始管理员失败；数据库中可能已经存在管理员。")

    with _database(path) as db:
        admin = _find_admin(db)
        if not admin:
            raise RuntimeError("管理员创建后仍无法读取。")
        return dict(admin)


def _ensure_friendship(
    db,
    first_id: int,
    second_id: int,
    first_name: str,
    second_name: str,
    now: str,
) -> bool:
    low, high = sorted((int(first_id), int(second_id)))
    existed = db.execute(
        "SELECT 1 FROM friendships WHERE user_low_id=? AND user_high_id=?",
        (low, high),
    ).fetchone() is not None

    db.execute(
        "INSERT OR IGNORE INTO friendships(user_low_id,user_high_id,created_at) VALUES(?,?,?)",
        (low, high, now),
    )
    db.execute(
        "INSERT OR IGNORE INTO dm_conversations(user_low_id,user_high_id,created_at) VALUES(?,?,?)",
        (low, high, now),
    )

    requests = db.execute(
        """SELECT id FROM friend_requests
           WHERE (sender_user_id=? AND recipient_user_id=?)
              OR (sender_user_id=? AND recipient_user_id=?)""",
        (first_id, second_id, second_id, first_id),
    ).fetchall()
    if requests:
        db.execute(
            """UPDATE friend_requests SET status='accepted',updated_at=?
               WHERE (sender_user_id=? AND recipient_user_id=?)
                  OR (sender_user_id=? AND recipient_user_id=?)""",
            (now, first_id, second_id, second_id, first_id),
        )
    else:
        db.execute(
            """INSERT INTO friend_requests(
                   sender_user_id,recipient_user_id,status,created_at,updated_at
               ) VALUES(?,?,'accepted',?,?)""",
            (first_id, second_id, now, now),
        )

    db.execute(
        """INSERT OR IGNORE INTO friend_notes(owner_user_id,friend_user_id,note,updated_at)
           VALUES(?,?,?,?)""",
        (first_id, second_id, second_name, now),
    )
    db.execute(
        """INSERT OR IGNORE INTO friend_notes(owner_user_id,friend_user_id,note,updated_at)
           VALUES(?,?,?,?)""",
        (second_id, first_id, first_name, now),
    )
    for user_id in (first_id, second_id):
        db.execute(
            "INSERT OR IGNORE INTO account_points(user_id,points,streak,updated_at) VALUES(?,?,?,?)",
            (user_id, "0", "0", now),
        )
    return existed


def _get_or_create_seeded_user(
    db,
    *,
    batch_key: str,
    ordinal: int,
    username: str,
    display_name: str,
    password: str,
    now: str,
) -> dict[str, Any]:
    marked = db.execute(
        f"""SELECT u.* FROM {MARKER_TABLE} q
            JOIN users u ON u.id=q.user_id
            WHERE q.batch_key=? AND q.ordinal=?""",
        (batch_key, ordinal),
    ).fetchone()
    if marked:
        if marked["deleted_at"] is not None:
            raise ValueError(
                f"测试账号 {user_uid(marked['id'])} 已停用但仍保留批次标记；请先使用 --cleanup 清理。"
            )
        if not verify_password(password, marked["pw_hash"]):
            raise ValueError(
                f"已有测试账号 {user_uid(marked['id'])} 的密码与本次输入不一致；脚本不会重置账号密码。"
            )
        return {
            "id": int(marked["id"]),
            "username": marked["username"],
            "display_name": marked["display_name"],
            "created": False,
        }

    collision = db.execute(
        "SELECT id FROM users WHERE username=? COLLATE NOCASE AND deleted_at IS NULL LIMIT 1",
        (username,),
    ).fetchone()
    if collision:
        raise ValueError(
            f"用户名 {username} 已被非本脚本账号使用；请更换 --prefix，不会复用或覆盖该账号。"
        )
    cursor = db.execute(
        """INSERT INTO users(username,display_name,pw_hash,is_admin,created_at)
           VALUES(?,?,?,?,?)""",
        (username, display_name, hash_password(password), 0, now),
    )
    user_id = int(cursor.lastrowid)
    db.execute(
        f"""INSERT INTO {MARKER_TABLE}
           (user_id,batch_key,ordinal,original_username,created_at)
           VALUES(?,?,?,?,?)""",
        (user_id, batch_key, ordinal, username, now),
    )
    db.execute(
        "INSERT OR IGNORE INTO account_points(user_id,points,streak,updated_at) VALUES(?,?,?,?)",
        (user_id, "0", "0", now),
    )
    return {
        "id": user_id,
        "username": username,
        "display_name": display_name,
        "created": True,
    }


def seed_test_accounts(
    db_path: str | Path,
    *,
    admin_uid: str,
    count: int = MAX_ACCOUNTS,
    prefix: str = DEFAULT_PREFIX,
    display_prefix: str = "测试玩家",
    owner_display_name: str = "测试房主",
    password: str,
) -> list[dict[str, Any]]:
    """Create one ordinary room owner plus a batch of players who are all friends with it."""
    path = Path(db_path).expanduser().resolve()
    _load_app_helpers()
    if not 1 <= count <= MAX_ACCOUNTS:
        raise ValueError(f"测试玩家数量必须为 1～{MAX_ACCOUNTS}。")
    if not re.fullmatch(r"[A-Za-z0-9_]{1,35}", prefix):
        raise ValueError("账号前缀只允许英文、数字和下划线，长度为 1～35。")
    display_prefix = display_prefix.strip()
    owner_display_name = owner_display_name.strip()
    if len(display_prefix) + 2 > 40:
        raise ValueError("玩家显示名前缀加两位编号后不能超过 40 个字符。")
    if not 1 <= len(owner_display_name) <= 40:
        raise ValueError("测试房主显示名须为 1～40 个字符。")
    if not 8 <= len(password) <= 200:
        raise ValueError("测试账号密码须为 8～200 个字符。")

    _ensure_app_database(path)
    records: list[dict[str, Any]] = []
    with _database(path) as db:
        _ensure_isolated_database(db)
        _ensure_marker_table(db)
        if not _find_admin(db, admin_uid):
            raise ValueError(f"找不到可用的管理员账号：{admin_uid}")
        now = utcnow()

        owner = _get_or_create_seeded_user(
            db,
            batch_key=prefix,
            ordinal=0,
            username=f"{prefix}_host",
            display_name=owner_display_name,
            password=password,
            now=now,
        )
        records.append(
            {
                "role": "测试房主",
                "uid": user_uid(owner["id"]),
                "username": owner["username"],
                "display_name": owner["display_name"],
                "created": owner["created"],
                "friendship": "房主",
            }
        )

        for ordinal in range(1, count + 1):
            player = _get_or_create_seeded_user(
                db,
                batch_key=prefix,
                ordinal=ordinal,
                username=f"{prefix}_{ordinal:02d}",
                display_name=f"{display_prefix}{ordinal:02d}",
                password=password,
                now=now,
            )
            already_friends = _ensure_friendship(
                db,
                owner["id"],
                player["id"],
                owner["display_name"],
                player["display_name"],
                now,
            )
            records.append(
                {
                    "role": "测试玩家",
                    "uid": user_uid(player["id"]),
                    "username": player["username"],
                    "display_name": player["display_name"],
                    "created": player["created"],
                    "friendship": "已存在" if already_friends else "已建立",
                }
            )

    return records


def _write_csv(output_path: Path, admin: dict[str, Any], records: list[dict[str, Any]]) -> None:
    _load_app_helpers()
    output_path = output_path.expanduser().resolve()
    output_path.parent.mkdir(parents=True, exist_ok=True)
    temp_path = output_path.with_name(output_path.name + ".tmp")
    rows = [
        {
            "role": "测试管理员（清理账号用）",
            "uid": user_uid(admin["id"]),
            "username": admin["username"],
            "display_name": admin["display_name"],
        }
    ]
    rows.extend(
        {key: record[key] for key in ("role", "uid", "username", "display_name")}
        for record in records
    )
    try:
        with temp_path.open("w", encoding="utf-8-sig", newline="") as handle:
            writer = csv.DictWriter(
                handle,
                fieldnames=("role", "uid", "username", "display_name"),
            )
            writer.writeheader()
            writer.writerows(rows)
        temp_path.replace(output_path)
    finally:
        if temp_path.exists():
            temp_path.unlink()


def cleanup_seeded_accounts(
    db_path: str | Path,
    *,
    admin_uid: str,
    admin_password: str,
    prefix: str = DEFAULT_PREFIX,
) -> int:
    """Soft-delete only accounts marked as created by this script's batch."""
    path = Path(db_path).expanduser().resolve()
    app_module = _load_app_helpers()
    _ensure_app_database(path)
    with _database(path) as db:
        tables = {
            row["name"]
            for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        if MARKER_TABLE not in tables:
            return 0
        targets = db.execute(
            f"""SELECT u.id,u.deleted_at,u.is_admin FROM {MARKER_TABLE} q
                JOIN users u ON u.id=q.user_id
                WHERE q.batch_key=? ORDER BY q.ordinal""",
            (prefix,),
        ).fetchall()
        for target in targets:
            if target["deleted_at"] is not None:
                continue
            if target["is_admin"]:
                raise ValueError(
                    f"批次账号 {user_uid(target['id'])} 已被提升为管理员，脚本不会自动停用它。"
                )
            owned_room = db.execute(
                "SELECT id FROM rooms WHERE owner_id=? LIMIT 1", (target["id"],)
            ).fetchone()
            if owned_room:
                raise ValueError(
                    f"批次账号 {user_uid(target['id'])} 是房间 {owned_room['id']} 的房主；请先转移或删除该房间，再清理账号。"
                )
            judge_room = db.execute(
                """SELECT j.room_id FROM room_judges j
                   JOIN rooms r ON r.id=j.room_id
                   WHERE j.user_id=? AND j.left_at IS NULL AND r.status='open'
                   LIMIT 1""",
                (target["id"],),
            ).fetchone()
            if judge_room:
                raise ValueError(
                    f"批次账号 {user_uid(target['id'])} 仍是开放房间 {judge_room['room_id']} 的真人裁判；请先让其退出裁判席，再清理账号。"
                )
    if not targets:
        return 0

    try:
        from fastapi.testclient import TestClient
    except ImportError as exc:
        raise RuntimeError(
            "清理功能需要开发依赖，请先执行 python -m pip install -r requirements-dev.txt。"
        ) from exc

    app = app_module.create_app(path)
    deleted = 0
    # Do not enter TestClient's lifespan: startup would start the workflow worker
    # and could resume queued model requests during account cleanup.
    client = TestClient(app)
    try:
        login = client.post(
            "/api/login",
            json={"uid": admin_uid.strip().upper(), "password": admin_password},
        )
        if login.status_code != 200:
            raise RuntimeError(f"管理员登录失败（HTTP {login.status_code}）：{login.text}")
        me = client.get("/api/me")
        if me.status_code != 200 or not me.json().get("user", {}).get("is_admin"):
            raise RuntimeError("当前登录账号不是有效管理员，不能清理测试账号。")

        for target in targets:
            account_id = int(target["id"])
            uid = user_uid(account_id)
            if target["deleted_at"] is not None:
                with _database(path) as db:
                    db.execute(f"DELETE FROM {MARKER_TABLE} WHERE user_id=?", (account_id,))
                deleted += 1
                continue

            me = client.get("/api/me")
            csrf = me.json()["user"]["csrf"]
            response = client.request(
                "DELETE",
                f"/api/admin/users/{uid}",
                json={"confirm": True},
                headers={"X-CSRF-Token": csrf},
            )
            if response.status_code not in (200, 404):
                raise RuntimeError(
                    f"停用测试账号 {uid} 失败（HTTP {response.status_code}）：{response.text}"
                )
            with _database(path) as db:
                db.execute(f"DELETE FROM {MARKER_TABLE} WHERE user_id=?", (account_id,))
            deleted += 1

    finally:
        client.close()
    return deleted


def _prompt_test_password() -> str:
    password = getpass.getpass("设置本批测试账号的统一密码（至少 8 位）: ")
    confirmation = getpass.getpass("再次输入测试账号密码: ")
    if password != confirmation:
        raise ValueError("两次输入的测试账号密码不一致。")
    if not 8 <= len(password) <= 200:
        raise ValueError("测试账号密码须为 8～200 位。")
    return password


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="在独立的本地 SQLite 测试数据库中创建图灵实验室人工验收账号。"
    )
    parser.add_argument("--db", required=True, help="独立测试数据库路径，例如 data/turing-test.sqlite3")
    parser.add_argument(
        "--confirm-local",
        action="store_true",
        required=True,
        help="确认目标为本地测试数据库；不接受 Railway 环境或应用默认数据库",
    )
    parser.add_argument("--admin-uid", help="选择哪个管理员账号用于清理测试账号；默认选择第一个有效管理员")
    parser.add_argument("--admin-username", default="qa_admin", help="新数据库首次创建管理员时使用的登录名")
    parser.add_argument("--admin-display-name", default="测试管理员", help="新数据库首次创建管理员时使用的显示名")
    parser.add_argument("--count", type=int, default=MAX_ACCOUNTS, help=f"普通测试玩家数量，最多 {MAX_ACCOUNTS} 个（另建一个测试房主）")
    parser.add_argument("--prefix", default=DEFAULT_PREFIX, help="测试账号用户名及清理批次前缀")
    parser.add_argument("--display-prefix", default="测试玩家", help="测试账号显示名前缀")
    parser.add_argument("--output", help="账号清单 CSV 路径；默认与数据库放在同一目录")
    parser.add_argument("--cleanup", action="store_true", help="软删除本批次由脚本创建的测试账号")
    return parser


def _ensure_isolated_database_for_path(path: Path) -> None:
    with _database(path) as db:
        _ensure_isolated_database(db)


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        path = validate_database_path(args.db, confirm_local=args.confirm_local)
        output = Path(args.output) if args.output else path.with_name(f"{path.stem}-accounts.csv")
        if not args.cleanup:
            output = output.expanduser().resolve()
            if output.suffix.lower() != ".csv":
                raise ValueError("账号清单输出文件必须使用 .csv 扩展名。")
            if output in {path, Path(DATABASE).resolve()}:
                raise ValueError("CSV 输出路径不能覆盖 SQLite 数据库或应用默认数据库。")

        # Only after --db, --confirm-local, and Railway checks pass may app
        # helpers be imported. The import mode suppresses app.py's default
        # create_app() so DB_PATH cannot initialize an unrelated database.
        _load_app_helpers()
        _ensure_app_database(path)

        if args.cleanup:
            with _database(path) as db:
                admin = _find_admin(db, args.admin_uid)
                if not admin:
                    raise ValueError("清理需要一个有效管理员账号；请检查 --admin-uid。")
                tables = {
                    row["name"]
                    for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")
                }
                batch_exists = (
                    db.execute(
                        f"SELECT 1 FROM {MARKER_TABLE} WHERE batch_key=? LIMIT 1",
                        (args.prefix,),
                    ).fetchone()
                    if MARKER_TABLE in tables
                    else None
                )
            if not batch_exists:
                print(f"批次 {args.prefix!r} 没有可清理的脚本创建账号。")
                return 0
            admin_password = getpass.getpass("输入管理员密码以确认清理: ")
            deleted = cleanup_seeded_accounts(
                path,
                admin_uid=user_uid(admin["id"]),
                admin_password=admin_password,
                prefix=args.prefix,
            )
            print(f"已停用并清理 {deleted} 个 {args.prefix!r} 批次账号。")
            print("账号采用软删除；历史比赛记录不会被物理删除。")
            return 0

        if not 1 <= args.count <= MAX_ACCOUNTS:
            raise ValueError(f"--count 必须为 1～{MAX_ACCOUNTS}。")
        _ensure_isolated_database_for_path(path)
        admin = _ensure_admin(
            path,
            args.admin_uid,
            args.admin_username,
            args.admin_display_name,
        )
        password = _prompt_test_password()
        records = seed_test_accounts(
            path,
            admin_uid=user_uid(admin["id"]),
            count=args.count,
            prefix=args.prefix,
            display_prefix=args.display_prefix,
            password=password,
        )
        _write_csv(output, admin, records)
        created_count = sum(bool(item["created"]) for item in records)
        linked_count = sum(item["friendship"] == "已建立" for item in records)
        owner = next(item for item in records if item["role"] == "测试房主")
        player_records = [item for item in records if item["role"] == "测试玩家"]
        print(f"测试管理员 UID（用于清理）：{user_uid(admin['id'])}")
        print(f"普通测试房主 UID：{owner['uid']}")
        print(f"本次新建账号：{created_count}；复用已有账号：{len(records) - created_count}")
        print(f"其中测试玩家：{len(player_records)}；已建立好友关系：{linked_count}")
        print("测试账号统一密码：本次输入的密码（不会写入 CSV）")
        print(f"账号清单：{output.resolve()}")
        print(f"本地测试数据库：{path}")
        print("所有测试玩家均已与普通测试房主建立好友关系。")
        return 0
    except (ValueError, RuntimeError, sqlite3.Error) as exc:
        parser.error(str(exc))
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
