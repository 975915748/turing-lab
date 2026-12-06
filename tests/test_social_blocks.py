"""Directed social blocks: HTTP, SQLite, WebSocket and transaction regressions."""

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest
from fastapi.testclient import TestClient

from app import create_app, db_open, init_db, seed_admin


def request(client, method, route, body=None, status=200, match=None):
    me = client.get("/api/me")
    headers = {}
    if me.status_code == 200 and method != "GET":
        headers["X-CSRF-Token"] = me.json()["user"]["csrf"]
    if match is not None:
        headers["X-Match-Number"] = str(match)
    response = client.request(method, route, json=body, headers=headers)
    assert response.status_code == status, (route, response.status_code, response.text)
    return response.json() if response.content else {}


def post(client, route, body=None, status=200, match=None):
    return request(client, "POST", route, body or {}, status, match)


def make_friends(first, second):
    first_uid = first.get("/api/me").json()["user"]["uid"]
    second_uid = second.get("/api/me").json()["user"]["uid"]
    created = post(first, "/api/friends/requests", {"uid": second_uid})
    post(second, f"/api/friends/requests/{created['request_id']}/accept")
    return first_uid, second_uid


@pytest.fixture
def env(tmp_path):
    path = tmp_path / "social-blocks.sqlite3"
    seed_admin(path, "block_admin", "拉黑测试管理员", "admin-password")
    app = create_app(path)
    admin = TestClient(app)
    post(admin, "/api/login", {"username": "block_admin", "password": "admin-password"})
    users = []
    for index in range(4):
        client = TestClient(app)
        registered = post(client, "/api/register", {
            "username": f"block_player_{index}",
            "display_name": f"拉黑测试玩家{index}",
            "password": "player-password",
        })
        users.append((client, registered["uid"]))
    return path, app, admin, users


def test_block_cancels_pending_social_items_and_preserves_read_only_history_and_ws(env):
    path, _, _, users = env
    first, first_uid = users[0]
    second, second_uid = users[1]
    make_friends(first, second)
    sent = post(first, f"/api/messages/{second_uid}", {
        "text": "拉黑前已发送的历史私信",
        "client_message_id": "before-block",
    })
    first_room = post(first, "/api/rooms", {"title": "拉黑发起方房间"})
    second_room = post(second, "/api/rooms", {"title": "拉黑接收方房间"})
    first_invite = post(first, f"/api/rooms/{first_room['room_id']}/invites", {
        "uids": [second_uid], "role": "player",
    })["results"][0]["invite_id"]
    second_invite = post(second, f"/api/rooms/{second_room['room_id']}/invites", {
        "uids": [first_uid], "role": "judge",
    })["results"][0]["invite_id"]

    first_id, second_id = int(first_uid[2:]), int(second_uid[2:])
    with db_open(path) as db:
        now = "2026-12-05T00:00:00+00:00"
        db.execute(
            """UPDATE friend_requests SET status='pending',updated_at=?
               WHERE sender_user_id=? AND recipient_user_id=?""",
            (now, first_id, second_id),
        )
        db.execute(
            """INSERT INTO friend_requests(
                sender_user_id,recipient_user_id,status,created_at,updated_at
            ) VALUES(?,?,'pending',?,?)""",
            (second_id, first_id, now, now),
        )

    with first.websocket_connect("/ws/messages") as first_socket:
        with second.websocket_connect("/ws/messages") as second_socket:
            assert first_socket.receive_json() == {"type": "connected"}
            assert second_socket.receive_json() == {"type": "connected"}
            result = post(first, f"/api/me/blocks/{second_uid}")
            assert result["ok"] is True
            assert result["blocked_by_me"] is True
            # The account channel receives only a generic refresh signal.
            assert second_socket.receive_json() == {"type": "social_updated"}
            assert first_socket.receive_json() == {"type": "social_updated"}

    first_social = first.get("/api/me/social").json()
    second_social = second.get("/api/me/social").json()
    assert first_social["friends"] == second_social["friends"] == []
    assert first_social["incoming"] == first_social["outgoing"] == []
    assert second_social["incoming"] == second_social["outgoing"] == []
    assert first.get("/api/me/blocks").json()["blocks"][0]["uid"] == second_uid
    assert second.get("/api/me/blocks").json()["blocks"] == []
    post(first, f"/api/rooms/{first_room['room_id']}/invites", {
        "uids": [second_uid], "role": "player",
    }, status=403)
    post(second, f"/api/rooms/{second_room['room_id']}/invites", {
        "uids": [first_uid], "role": "judge",
    }, status=403)
    assert first.get(f"/api/users/search?uid={second_uid}").json()["blocked_by_me"] is True
    # Search never exposes the other account's block list or reverse block state.
    assert second.get(f"/api/users/search?uid={first_uid}").json()["blocked_by_me"] is False

    assert first.get("/api/me/room-invites").json()["received"] == []
    assert first.get("/api/me/room-invites").json()["sent"] == []
    assert second.get("/api/me/room-invites").json()["received"] == []
    assert second.get("/api/me/room-invites").json()["sent"] == []
    with db_open(path) as db:
        statuses = {
            row["id"]: row["status"]
            for row in db.execute(
                "SELECT id,status FROM room_invites WHERE id IN (?,?)",
                (first_invite, second_invite),
            )
        }
        requests = db.execute(
            """SELECT status FROM friend_requests
               WHERE (sender_user_id=? AND recipient_user_id=?)
                  OR (sender_user_id=? AND recipient_user_id=?)""",
            (first_id, second_id, second_id, first_id),
        ).fetchall()
    assert statuses == {first_invite: "cancelled", second_invite: "cancelled"}
    assert len(requests) == 2 and all(row["status"] == "rejected" for row in requests)

    first_history = first.get(f"/api/messages/{second_uid}").json()
    second_history = second.get(f"/api/messages/{first_uid}").json()
    assert first_history["can_send"] is False
    assert second_history["can_send"] is False
    assert first_history["blocked_by_me"] is True
    assert second_history["blocked_by_me"] is False
    assert first_history["messages"][0]["text"] == "拉黑前已发送的历史私信"
    assert second_history["messages"][0]["id"] == sent["message"]["id"]
    blocked_first = first.post(
        f"/api/messages/{second_uid}",
        json={"text": "拉黑后不能发送", "client_message_id": "after-block-first"},
        headers={"X-CSRF-Token": first.get("/api/me").json()["user"]["csrf"]},
    )
    blocked_second = second.post(
        f"/api/messages/{first_uid}",
        json={"text": "拉黑后也不能反向发送", "client_message_id": "after-block-second"},
        headers={"X-CSRF-Token": second.get("/api/me").json()["user"]["csrf"]},
    )
    assert blocked_first.status_code == blocked_second.status_code == 403
    assert blocked_first.json()["detail"] == blocked_second.json()["detail"] == "无法完成该操作。"
    post(first, "/api/friends/requests", {"uid": second_uid}, status=403)
    post(second, "/api/friends/requests", {"uid": first_uid}, status=403)


def test_blocks_are_directional_unblock_does_not_restore_friendship_and_third_party_is_unaffected(env):
    _, _, _, users = env
    first, first_uid = users[0]
    second, second_uid = users[1]
    third, third_uid = users[2]
    # Keep an existing conversation so the history endpoint can report its
    # read-only can_send state after the two accounts unblock each other.
    make_friends(first, second)
    make_friends(first, third)
    post(first, f"/api/me/blocks/{second_uid}")
    post(second, f"/api/me/blocks/{first_uid}")

    assert [item["uid"] for item in first.get("/api/me/blocks").json()["blocks"]] == [second_uid]
    assert [item["uid"] for item in second.get("/api/me/blocks").json()["blocks"]] == [first_uid]

    request(first, "DELETE", f"/api/me/blocks/{second_uid}")
    assert first.get("/api/me/blocks").json()["blocks"] == []
    assert [item["uid"] for item in second.get("/api/me/blocks").json()["blocks"]] == [first_uid]
    post(first, "/api/friends/requests", {"uid": second_uid}, status=403)
    post(second, "/api/friends/requests", {"uid": first_uid}, status=403)

    # An unrelated third account remains fully usable.
    post(first, f"/api/messages/{third_uid}", {
        "text": "第三账号不受影响",
        "client_message_id": "third-party-still-works",
    })
    assert third_uid in [friend["uid"] for friend in first.get("/api/me/social").json()["friends"]]

    request(second, "DELETE", f"/api/me/blocks/{first_uid}")
    assert second.get("/api/me/social").json()["friends"] == []
    first_friends = first.get("/api/me/social").json()["friends"]
    assert second_uid not in [friend["uid"] for friend in first_friends]
    assert third_uid in [friend["uid"] for friend in first_friends]
    assert first.get(f"/api/messages/{second_uid}").json()["can_send"] is False

    new_request = post(first, "/api/friends/requests", {"uid": second_uid})
    post(second, f"/api/friends/requests/{new_request['request_id']}/accept")
    assert second_uid in [friend["uid"] for friend in first.get("/api/me/social").json()["friends"]]
    assert first.get(f"/api/messages/{second_uid}").json()["can_send"] is True
    post(first, f"/api/messages/{second_uid}", {
        "text": "重新建立好友后可以发送",
        "client_message_id": "after-refriend",
    })


def test_old_pending_friend_request_and_room_invite_acceptance_cannot_bypass_block(env):
    path, _, _, users = env
    first, first_uid = users[0]
    second, second_uid = users[1]
    make_friends(first, second)
    room = post(first, "/api/rooms", {"title": "旧邀请不能绕过拉黑"})
    invite = post(first, f"/api/rooms/{room['room_id']}/invites", {
        "uids": [second_uid], "role": "player",
    })["results"][0]["invite_id"]
    first_id, second_id = int(first_uid[2:]), int(second_uid[2:])
    with db_open(path) as db:
        request_row = db.execute(
            "SELECT id FROM friend_requests WHERE sender_user_id=? AND recipient_user_id=?",
            (first_id, second_id),
        ).fetchone()
        assert request_row is not None
        request_id = int(request_row["id"])
        db.execute(
            "UPDATE friend_requests SET status='pending' WHERE id=?",
            (request_id,),
        )

    post(first, f"/api/me/blocks/{second_uid}")
    with db_open(path) as db:
        # Simulate a stale pending row from an older or interrupted writer.
        db.execute("UPDATE friend_requests SET status='pending' WHERE id=?", (request_id,))
        db.execute("UPDATE room_invites SET status='pending' WHERE id=?", (invite,))

    post(second, f"/api/friends/requests/{request_id}/accept", status=409)
    post(second, f"/api/room-invites/{invite}/accept", status=409)
    with db_open(path) as db:
        assert db.execute(
            "SELECT status FROM friend_requests WHERE id=?", (request_id,)
        ).fetchone()["status"] == "rejected"
        assert db.execute(
            "SELECT status FROM room_invites WHERE id=?", (invite,)
        ).fetchone()["status"] == "cancelled"
        assert not db.execute(
            "SELECT 1 FROM friendships WHERE user_low_id=? AND user_high_id=?",
            (min(first_id, second_id), max(first_id, second_id)),
        ).fetchone()
        assert not db.execute(
            "SELECT 1 FROM members WHERE room_id=? AND user_id=?",
            (room["room_id"], second_id),
        ).fetchone()


def test_admin_batch_invites_fail_atomically_when_any_recipient_blocks(env):
    path, _, admin, users = env
    first, first_uid = users[0]
    second, second_uid = users[1]
    make_friends(admin, first)
    make_friends(admin, second)
    room = post(admin, "/api/rooms", {"title": "管理员批量邀请拉黑门禁"})
    post(admin, f"/api/me/blocks/{second_uid}")

    response = admin.post(
        f"/api/rooms/{room['room_id']}/invites",
        json={"uids": [first_uid, second_uid], "role": "player"},
        headers={"X-CSRF-Token": admin.get("/api/me").json()["user"]["csrf"]},
    )
    assert response.status_code == 403
    assert response.json()["detail"] == "无法完成该操作，本批邀请均未发送。"
    with db_open(path) as db:
        assert db.execute(
            "SELECT COUNT(*) FROM room_invites WHERE room_id=? AND status='pending'",
            (room["room_id"],),
        ).fetchone()[0] == 0



def test_block_list_is_paginated_idempotent_and_owner_scoped(env):
    _, _, _, users = env
    first, _ = users[0]
    second, second_uid = users[1]
    third, third_uid = users[2]
    fourth, fourth_uid = users[3]
    post(first, f"/api/me/blocks/{second_uid}")
    post(first, f"/api/me/blocks/{third_uid}")
    post(first, f"/api/me/blocks/{fourth_uid}")
    # Repeating the same operation cannot create a duplicate directed edge.
    post(first, f"/api/me/blocks/{second_uid}")

    page_one = first.get("/api/me/blocks?limit=2").json()
    assert len(page_one["blocks"]) == 2
    assert page_one["has_more"] is True
    assert page_one["next_before_id"] is not None
    page_two = first.get(
        f"/api/me/blocks?limit=2&before_id={page_one['next_before_id']}"
    ).json()
    assert len(page_two["blocks"]) == 1
    assert page_two["has_more"] is False
    assert {row["uid"] for row in page_one["blocks"] + page_two["blocks"]} == {
        second_uid, third_uid, fourth_uid,
    }
    assert second.get("/api/me/blocks").json()["blocks"] == []
    with db_open(env[0]) as db:
        assert db.execute(
            "SELECT COUNT(*) FROM user_blocks WHERE blocker_id=?",
            (int(first.get("/api/me").json()["user"]["uid"][2:]),),
        ).fetchone()[0] == 3
        indexes = {row["name"] for row in db.execute(
            "SELECT name FROM sqlite_master WHERE type='index'")}
        assert "idx_user_blocks_owner_page" in indexes



def test_block_mutations_require_authentication_and_csrf_before_uid_validation(env):
    _, app, _, users = env
    unauthenticated = TestClient(app)
    authenticated, _ = users[0]

    for method in ("POST", "DELETE"):
        path = "/api/me/blocks/not-a-uid"
        headers = {"Origin": "http://testserver"}
        response = unauthenticated.request(method, path, json={}, headers=headers)
        assert response.status_code == 401
        # A logged-in caller still needs CSRF even when the target UID is invalid.
        response = authenticated.request(method, path, json={}, headers=headers)
        assert response.status_code == 403

    post(authenticated, "/api/me/blocks/not-a-uid", status=404)


def test_block_uid_validation_and_deleted_account_cleanup_notifies_survivor(env):
    path, _, admin, users = env
    first, first_uid = users[0]
    second, second_uid = users[1]
    third, third_uid = users[2]

    post(first, f"/api/me/blocks/{first_uid}", status=409)
    post(first, "/api/me/blocks/not-a-uid", status=404)
    post(first, "/api/me/blocks/TL99999999", status=404)
    post(first, f"/api/me/blocks/{third_uid}")

    with first.websocket_connect("/ws/messages") as socket:
        assert socket.receive_json() == {"type": "connected"}
        request(admin, "DELETE", f"/api/admin/users/{third_uid}", {"confirm": True})
        assert socket.receive_json() == {"type": "social_updated"}

    assert first.get("/api/me/blocks").json()["blocks"] == []
    post(first, f"/api/me/blocks/{third_uid}", status=404)
    # The account-deletion cleanup also leaves unrelated accounts untouched.
    post(first, "/api/friends/requests", {"uid": second_uid})
    assert first.get("/api/me/social").json()["outgoing"][0]["uid"] == second_uid
    with db_open(path) as db:
        assert db.execute(
            "SELECT COUNT(*) FROM user_blocks WHERE blocker_id=? OR blocked_id=?",
            (int(first_uid[2:]), int(first_uid[2:])),
        ).fetchone()[0] == 0


def test_block_and_message_send_race_obeys_immediate_transaction_order(env):
    path, app, _, users = env
    first, first_uid = users[0]
    second, second_uid = users[1]
    make_friends(first, second)
    second_session = TestClient(app)
    post(second_session, "/api/login", {
        "uid": first_uid, "password": "player-password",
    })
    barrier = Barrier(2)

    def submit_block():
        csrf = first.get("/api/me").json()["user"]["csrf"]
        barrier.wait()
        return first.post(
            f"/api/me/blocks/{second_uid}",
            json={},
            headers={"X-CSRF-Token": csrf},
        )

    def submit_message():
        csrf = second_session.get("/api/me").json()["user"]["csrf"]
        barrier.wait()
        return second_session.post(
            f"/api/messages/{second_uid}",
            json={"text": "并发边界消息", "client_message_id": "block-send-race"},
            headers={"X-CSRF-Token": csrf},
        )

    with ThreadPoolExecutor(max_workers=2) as pool:
        block_future = pool.submit(submit_block)
        message_future = pool.submit(submit_message)
        block_response = block_future.result()
        message_response = message_future.result()

    assert block_response.status_code == 200, block_response.text
    assert message_response.status_code in (200, 403), message_response.text
    if message_response.status_code == 403:
        assert message_response.json()["detail"] == "无法完成该操作。"
    # Once the block transaction commits, no subsequent send can be accepted.
    later = post(second_session, f"/api/messages/{second_uid}", {
        "text": "拉黑提交后的新消息",
        "client_message_id": "after-race",
    }, status=403)
    assert later["detail"] == "无法完成该操作。"
    with db_open(path) as db:
        count = db.execute(
            "SELECT COUNT(*) FROM dm_messages WHERE sender_user_id=? AND recipient_user_id=?",
            (int(first_uid[2:]), int(second_uid[2:])),
        ).fetchone()[0]
    assert count == (1 if message_response.status_code == 200 else 0)


def test_block_schema_upgrade_creates_a_pre_migration_backup(tmp_path):
    path = tmp_path / "social-block-upgrade.sqlite3"
    seed_admin(path, "migration_admin", "迁移管理员", "admin-password")
    create_app(path)
    with db_open(path) as db:
        db.execute("DROP TABLE user_blocks")
    init_db(path)

    with db_open(path) as db:
        assert db.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='user_blocks'"
        ).fetchone() is not None
        assert db.execute("SELECT COUNT(*) FROM users WHERE username='migration_admin'").fetchone()[0] == 1

    backups = list(tmp_path.glob("social-block-upgrade.pre-v1_15-*.sqlite3"))
    assert len(backups) == 1
    with db_open(backups[0]) as backup:
        assert backup.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='user_blocks'"
        ).fetchone() is None
        assert backup.execute("SELECT COUNT(*) FROM users WHERE username='migration_admin'").fetchone()[0] == 1


def test_block_does_not_change_room_membership_or_judge_anonymity(env):
    _, app, admin, users = env
    first, first_uid = users[0]
    second, second_uid = users[1]
    judge = TestClient(app)
    room = post(admin, "/api/rooms", {"title": "拉黑不影响比赛"})
    base = f"/api/rooms/{room['room_id']}"
    post(first, "/api/join", {"code": room["code"], "role": "player"})
    post(second, "/api/join", {"code": room["code"], "role": "player"})
    make_friends(first, second)
    first_alias = first.get(base).json()["mine"]
    second_alias = second.get(base).json()["mine"]

    judge_uid = post(admin, base + "/judges", {
        "username": "block_test_judge",
        "display_name": "不应泄露的裁判账号名",
        "password": "judge-password",
    })["uid"]
    post(judge, "/api/login", {"uid": judge_uid, "password": "judge-password"})
    post(first, f"/api/me/blocks/{second_uid}")

    assert first.get(base).json()["mine"] == first_alias
    assert second.get(base).json()["mine"] == second_alias
    assert first.get(base).status_code == second.get(base).status_code == 200
    post(first, base + "/chat", {"match_number": 1, "text": "拉黑后房间公共聊天仍可用"})
    assert second.get(base + "/chat?match_number=1").json()["messages"][0]["text"] == "拉黑后房间公共聊天仍可用"

    post(judge, base + "/judge-questions", {"text": "拉黑后比赛仍然正常"}, match=1)
    post(admin, base + "/start")
    post(first, base + "/answers", {"text": "玩家甲的秘密回答"})
    post(second, base + "/answers", {"text": "玩家乙的秘密回答"})
    judge_view = judge.get(base).json()
    assert judge_view["is_judge"] is True
    assert "humans" not in judge_view and "ais" not in judge_view
    assert judge_view["rounds"][0]["status"] == "revealed"
    assert set(judge_view["rounds"][0]["answers"]) == {first_alias, second_alias}
    serialized = str(judge_view)
    assert "block_player_0" not in serialized and "block_player_1" not in serialized
    assert "拉黑测试玩家0" not in serialized and "拉黑测试玩家1" not in serialized

def test_block_does_not_change_room_owner_or_admin_management_permissions(env):
    _, _, admin, users = env
    player, _ = users[0]
    owner, owner_uid = users[1]
    make_friends(player, owner)
    admin_uid = admin.get("/api/me").json()["user"]["uid"]

    room = post(owner, "/api/rooms", {"title": "拉黑不影响比赛管理权限"})
    base = f"/api/rooms/{room['room_id']}"
    post(player, "/api/join", {"code": room["code"], "role": "player"})

    post(player, f"/api/me/blocks/{owner_uid}")
    post(player, f"/api/me/blocks/{admin_uid}")

    assert owner.get(base).json()["can_manage"] is True
    assert admin.get(base).json()["can_manage"] is True
    assert player.get(base).json()["can_manage"] is False

    request(owner, "PUT", base + "/visibility", {
        "public_listing": False,
        "public_description": "普通房主管理权限仍有效",
    })
    request(admin, "PUT", base + "/visibility", {
        "public_listing": False,
        "public_description": "系统管理员权限仍有效",
    })
    assert owner.get(base).json()["public_description"] == "系统管理员权限仍有效"
    assert admin.get(base).json()["can_manage"] is True

