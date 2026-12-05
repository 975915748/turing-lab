"""Account recovery code API, persistence, concurrency and rate-limit tests."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from account_recovery import reserve_recovery_attempt
from app import db_open
from test_social_points import fixture_clients, post, request


@pytest.fixture
def env(tmp_path):
    return fixture_clients(tmp_path)


def uid_of(client):
    return client.get("/api/me").json()["user"]["uid"]


def make_code(client, password="player-password"):
    return post(client, "/api/me/recovery", {"current_password": password})


def reset(app, uid, code, password="recovered-password", confirm=None, client=None):
    client = client or TestClient(app)
    return client.post("/api/account-recovery/reset", json={
        "uid": uid,
        "recovery_code": code,
        "new_password": password,
        "confirm_password": confirm if confirm is not None else password,
    })


def test_recovery_generation_rotation_status_and_revocation(env):
    path, _app, _admin, player, *_ = env
    uid = uid_of(player)
    user_id = int(uid[2:])
    status = player.get("/api/me/recovery").json()
    assert status == {"has_code": False, "created_at": None}
    assert post(player, "/api/me/recovery", {"current_password": "wrong-password"}, 403) == {
        "detail": "当前密码不正确。"
    }
    with db_open(path) as db:
        assert db.execute(
            "SELECT 1 FROM account_recovery_credentials WHERE user_id=?", (user_id,)
        ).fetchone() is None

    csrf = player.get("/api/me").json()["user"]["csrf"]
    first_response = player.post(
        "/api/me/recovery",
        json={"current_password": "player-password"},
        headers={"X-CSRF-Token": csrf},
    )
    assert first_response.status_code == 200
    assert first_response.headers.get("cache-control") == "no-store"
    first = first_response.json()
    first_code = first["recovery_code"]
    assert first["ok"] is True
    assert len(first_code.replace("-", "")) == 64
    assert first_code.count("-") == 7
    with db_open(path) as db:
        row = db.execute(
            "SELECT digest,created_at,version FROM account_recovery_credentials WHERE user_id=?",
            (user_id,),
        ).fetchone()
        assert row["digest"] != first_code
        assert first_code.replace("-", "") not in row["digest"]
        assert row["version"] == 1

    public_status = player.get("/api/me/recovery").json()
    assert public_status == {"has_code": True, "created_at": first["created_at"]}
    assert "digest" not in public_status and "recovery_code" not in public_status

    second = make_code(player)
    assert second["recovery_code"] != first_code
    with db_open(path) as db:
        row = db.execute(
            "SELECT version FROM account_recovery_credentials WHERE user_id=?", (user_id,)
        ).fetchone()
        assert row["version"] == 2

    assert request(
        player, "DELETE", "/api/me/recovery", {"current_password": "wrong-password"}, 403
    ) == {"detail": "当前密码不正确。"}
    assert player.get("/api/me/recovery").json()["has_code"] is True
    revoked = request(
        player, "DELETE", "/api/me/recovery", {"current_password": "player-password"}
    )
    assert revoked == {"ok": True, "revoked": True}
    assert player.get("/api/me/recovery").json() == {"has_code": False, "created_at": None}


def test_invalid_recovery_information_is_generic_and_wrong_code_does_not_consume(env):
    _path, app, _admin, player, other, *_ = env
    uid = uid_of(player)
    anonymous = TestClient(app)

    missing_code = reset(app, uid, "0" * 64, client=anonymous)
    unknown_uid = reset(app, "TL99999999", "0" * 64, client=anonymous)
    assert missing_code.status_code == unknown_uid.status_code == 400
    assert missing_code.json()["detail"] == unknown_uid.json()["detail"] == "恢复信息无效或已失效。"

    code = make_code(player)["recovery_code"]
    wrong = reset(app, uid, "0" * 64, client=anonymous)
    assert wrong.status_code == 400
    assert wrong.json()["detail"] == "恢复信息无效或已失效。"
    wrong_account = reset(app, uid_of(other), code, client=anonymous)
    assert wrong_account.status_code == 400
    assert wrong_account.json()["detail"] == "恢复信息无效或已失效。"
    oversized_uid = reset(app, uid + ("x" * 1000), code, client=anonymous)
    assert oversized_uid.status_code == 400
    assert oversized_uid.json()["detail"] == "恢复信息无效或已失效。"

    success = reset(app, uid, code, client=anonymous)
    assert success.status_code == 200
    assert success.json() == {"ok": True, "recovered": True}
    assert anonymous.get("/api/me").status_code == 401


def test_sensitive_values_are_not_echoed_by_recovery_validation_errors(env):
    _path, app, _admin, player, *_ = env
    uid = uid_of(player)
    client = TestClient(app)
    secret_code = "never-echo-this-recovery-code"
    secret_password = "never-echo-this-password"
    response = client.post("/api/account-recovery/reset", json={
        "uid": uid,
        "recovery_code": {"submitted": secret_code},
        "new_password": secret_password,
        "confirm_password": secret_password,
    })
    assert response.status_code == 400
    assert secret_code not in response.text
    assert secret_password not in response.text

    malformed_reset = client.post(
        "/api/account-recovery/reset",
        json=[uid, secret_code, secret_password, secret_password],
    )
    assert malformed_reset.status_code == 422
    assert secret_code not in malformed_reset.text
    assert secret_password not in malformed_reset.text

    csrf = player.get("/api/me").json()["user"]["csrf"]
    malformed_generate = player.post(
        "/api/me/recovery",
        json=[secret_password],
        headers={"X-CSRF-Token": csrf},
    )
    assert malformed_generate.status_code == 422
    assert secret_password not in malformed_generate.text

    grouped_secret = "deadbeef-" * 7 + "deadbeef"
    grouped_response = reset(
        app, uid, grouped_secret, password="valid-new-password", client=client,
    )
    assert grouped_response.status_code == 400
    assert grouped_secret not in grouped_response.text
    assert secret_password not in grouped_response.text


def test_recovery_reset_revokes_every_session_and_account_websocket(env):
    path, app, _admin, player, *_ = env
    uid = uid_of(player)
    user_id = int(uid[2:])
    code = make_code(player)["recovery_code"]
    second_session = TestClient(app)
    post(second_session, "/api/login", {"uid": uid, "password": "player-password"})
    room = post(player, "/api/rooms", {"title": "恢复后房间连接应失效"})

    with player.websocket_connect("/ws/messages?uid=" + uid) as socket:
        assert socket.receive_json() == {"type": "connected"}
        with player.websocket_connect(f"/ws/rooms/{room['room_id']}?uid={uid}") as room_socket:
            assert room_socket.receive_json()["type"] == "connected"
            result = reset(app, uid, code)
            assert result.status_code == 200
            with pytest.raises(WebSocketDisconnect):
                socket.receive_json()
            with pytest.raises(WebSocketDisconnect):
                room_socket.receive_json()

    assert player.get("/api/me").status_code == 401
    assert second_session.get("/api/me").status_code == 401
    with db_open(path) as db:
        assert db.execute(
            "SELECT COUNT(*) FROM sessions WHERE user_id=?", (user_id,)
        ).fetchone()[0] == 0
        assert db.execute(
            "SELECT 1 FROM account_recovery_credentials WHERE user_id=?", (user_id,)
        ).fetchone() is None


def test_admin_password_reset_invalidates_recovery_code(env):
    _path, app, admin, player, *_ = env
    uid = uid_of(player)
    code = make_code(player)["recovery_code"]
    post(admin, f"/api/admin/users/{uid}/password", {
        "password": "admin-reset-password", "confirm": True,
    })

    result = reset(app, uid, code)
    assert result.status_code == 400
    assert result.json()["detail"] == "恢复信息无效或已失效。"
    login = TestClient(app)
    post(login, "/api/login", {"uid": uid, "password": "admin-reset-password"})
    assert login.get("/api/me").status_code == 200


def test_account_deletion_invalidates_recovery_code(env):
    path, app, admin, player, *_ = env
    uid = uid_of(player)
    user_id = int(uid[2:])
    code = make_code(player)["recovery_code"]
    response = request(admin, "DELETE", f"/api/admin/users/{uid}", {"confirm": True})
    assert response["ok"] is True

    result = reset(app, uid, code)
    assert result.status_code == 400
    assert result.json()["detail"] == "恢复信息无效或已失效。"
    with db_open(path) as db:
        assert db.execute(
            "SELECT 1 FROM account_recovery_credentials WHERE user_id=?", (user_id,)
        ).fetchone() is None


def test_normal_password_change_preserves_recovery_code(env):
    _path, app, _admin, player, *_ = env
    uid = uid_of(player)
    code = make_code(player)["recovery_code"]
    changed = post(player, "/api/me/password", {
        "current_password": "player-password",
        "new_password": "changed-password",
        "confirm_password": "changed-password",
    })
    assert changed["signed_out"] is True
    assert changed["recovery_code_preserved"] is True
    assert player.get("/api/me").status_code == 401

    login = TestClient(app)
    post(login, "/api/login", {"uid": uid, "password": "changed-password"})
    result = reset(app, uid, code, password="final-password")
    assert result.status_code == 200


def test_two_concurrent_recovery_requests_can_consume_only_once(env):
    _path, app, _admin, player, *_ = env
    uid = uid_of(player)
    code = make_code(player)["recovery_code"]
    clients = [TestClient(app), TestClient(app)]

    def submit(args):
        client, password = args
        return reset(app, uid, code, password=password, client=client).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        statuses = list(pool.map(submit, zip(clients, ("first-password", "second-password"))))
    assert sorted(statuses) == [200, 400]

    login_results = []
    for password in ("first-password", "second-password"):
        client = TestClient(app)
        login_results.append(client.post("/api/login", json={"uid": uid, "password": password}).status_code)
    assert sorted(login_results) == [200, 401]


def test_uid_failure_limit_recovers_after_the_fifteen_minute_window(env):
    path, app, _admin, player, *_ = env
    uid = uid_of(player)
    code = make_code(player)["recovery_code"]
    anonymous = TestClient(app)

    for _ in range(5):
        response = reset(app, uid, "0" * 64, client=anonymous)
        assert response.status_code == 400
        assert response.json()["detail"] == "恢复信息无效或已失效。"

    blocked = reset(app, uid, code, client=anonymous)
    assert blocked.status_code == 429
    assert blocked.json()["detail"] == "恢复请求过于频繁，请 15 分钟后重试。"

    expired = (datetime.now(timezone.utc) - timedelta(minutes=16)).isoformat(timespec="seconds")
    with db_open(path) as db:
        db.execute("UPDATE account_recovery_attempts SET window_started_at=?", (expired,))
    recovered = reset(app, uid, code, client=anonymous)
    assert recovered.status_code == 200


def test_ip_failure_limit_applies_across_different_uids(env):
    _path, app, admin, *players = env
    admin_uid = uid_of(admin)
    admin_code = make_code(admin, "admin-password")["recovery_code"]
    anonymous = TestClient(app)
    for player in players:
        uid = uid_of(player)
        for _ in range(5):
            result = reset(app, uid, "0" * 64, client=anonymous)
            assert result.status_code == 400
    blocked = reset(app, admin_uid, admin_code, client=anonymous)
    assert blocked.status_code == 429


def test_request_limits_are_bounded_per_uid_and_ip(env):
    path, _app, _admin, _player, *_ = env
    with db_open(path) as db:
        assert all(
            reserve_recovery_attempt(db, "TL00000001", "192.0.2.10")
            for _ in range(10)
        )
        assert not reserve_recovery_attempt(db, "TL00000001", "192.0.2.10")
        db.execute("DELETE FROM account_recovery_attempts")
        assert all(
            reserve_recovery_attempt(db, f"TL{index:08d}", "192.0.2.20")
            for index in range(1, 41)
        )
        assert not reserve_recovery_attempt(db, "TL99999999", "192.0.2.20")


def test_malformed_recovery_requests_are_rate_limited_by_client_source(env):
    _path, app, *_ = env
    client = TestClient(app)
    secret = "never-echo-this-malformed-recovery-secret"
    malformed = '{"uid":"TL00000001","recovery_code":"' + secret + '"'
    headers = {"Origin": "http://testserver", "Content-Type": "application/json"}

    for _ in range(20):
        response = client.post(
            "/api/account-recovery/reset", content=malformed, headers=headers,
        )
        assert response.status_code == 422
        assert response.json()["detail"] == "恢复信息无效或已失效。"
        assert secret not in response.text

    blocked = client.post(
        "/api/account-recovery/reset", content=malformed, headers=headers,
    )
    assert blocked.status_code == 429
    assert blocked.json()["detail"] == "恢复请求过于频繁，请 15 分钟后重试。"


def test_recovery_reset_rejects_cross_origin_and_password_mismatch(env):
    _path, app, _admin, player, *_ = env
    uid = uid_of(player)
    code = make_code(player)["recovery_code"]
    anonymous = TestClient(app)
    body = {
        "uid": uid, "recovery_code": code,
        "new_password": "new-password", "confirm_password": "different-password",
    }
    mismatch = anonymous.post("/api/account-recovery/reset", json=body)
    assert mismatch.status_code == 422
    cross_origin = anonymous.post(
        "/api/account-recovery/reset",
        json={**body, "confirm_password": "new-password"},
        headers={"Origin": "https://evil.example"},
    )
    assert cross_origin.status_code == 403
    # Validation and cross-origin rejection must not consume the saved code.
    success = reset(app, uid, code, client=anonymous)
    assert success.status_code == 200



def test_password_validation_failures_are_rate_limited_without_consuming_code(env):
    path, app, _admin, player, *_ = env
    uid = uid_of(player)
    code = make_code(player)["recovery_code"]
    anonymous = TestClient(app)
    for _ in range(5):
        response = reset(
            app, uid, code, password="new-password",
            confirm="different-password", client=anonymous,
        )
        assert response.status_code == 422
    blocked = reset(app, uid, code, client=anonymous)
    assert blocked.status_code == 429
    assert blocked.json()["detail"] == "恢复请求过于频繁，请 15 分钟后重试。"

    expired = (datetime.now(timezone.utc) - timedelta(minutes=16)).isoformat(timespec="seconds")
    with db_open(path) as db:
        db.execute("UPDATE account_recovery_attempts SET window_started_at=?", (expired,))
    recovered = reset(app, uid, code, client=anonymous)
    assert recovered.status_code == 200


def test_authenticated_recovery_failures_share_uid_and_ip_limits(env):
    path, app, _admin, player, *_ = env
    uid = uid_of(player)
    code = make_code(player)["recovery_code"]
    for _ in range(3):
        request(player, "DELETE", "/api/me/recovery", {"current_password": "wrong-password"}, 403)
    for _ in range(2):
        post(player, "/api/me/recovery", {"current_password": "wrong-password"}, 403)

    anonymous = TestClient(app)
    blocked = reset(app, uid, code, client=anonymous)
    assert blocked.status_code == 429
    assert player.get("/api/me/recovery").json()["has_code"] is True

    expired = (datetime.now(timezone.utc) - timedelta(minutes=16)).isoformat(timespec="seconds")
    with db_open(path) as db:
        db.execute("UPDATE account_recovery_attempts SET window_started_at=?", (expired,))
    recovered = reset(app, uid, code, client=anonymous)
    assert recovered.status_code == 200


def test_ordinary_user_cannot_target_another_accounts_recovery(env):
    _path, _app, _admin, player, other, *_ = env
    other_uid = uid_of(other)
    uid = uid_of(player)
    response = player.post("/api/me/recovery", json={
        "current_password": "player-password",
        "user_id": other_uid,
    }, headers={"X-CSRF-Token": player.get("/api/me").json()["user"]["csrf"]})
    assert response.status_code == 200
    assert player.get("/api/me/recovery").json()["has_code"] is True
    assert other.get("/api/me/recovery").json() == {"has_code": False, "created_at": None}
    assert uid != other_uid
