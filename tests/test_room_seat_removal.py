"""Room owners can remove live contestant and judge seats without losing match history."""
import pytest
from app import create_app, db_open
from test_social_points import fixture_clients, post


@pytest.fixture
def lab(tmp_path):
    path, app, admin, host, player, third, judge = fixture_clients(tmp_path)
    room = post(host, "/api/rooms", {"title": "Seat removal"})
    base = f"/api/rooms/{room['room_id']}"
    post(player, "/api/join", {"code": room["code"]})
    post(third, "/api/join", {"code": room["code"]})
    return path, app, admin, host, player, third, judge, room, base


def test_nonadmin_owner_can_remove_all_seat_types_and_preserve_history(lab):
    path, _, _, host, player, third, judge, room, base = lab
    room_info = host.get(base).json()
    assert not room_info["is_admin"] and room_info["can_manage"] and room_info["is_owner"]

    ai_alias = post(host, base + "/ai", {"name": "待移除 AI"})["alias"]
    judge_uid = judge.get("/api/me").json()["user"]["uid"]
    judge_id = int(judge_uid[2:])
    post(host, base + "/judges/assign", {"uid": judge_uid, "label": "真人裁判甲"})
    ai_judge_id = post(host, base + "/ai-judges", {"name": "AI 裁判甲"})["id"]

    # The ordinary participant has no seat-management authority.
    post(player, base + f"/ai/{ai_alias}/remove", status=403)
    post(player, base + f"/ai-judges/{ai_judge_id}/remove", status=403)
    post(player, base + f"/judges/{judge_id}/remove", status=403)

    # Create historical material before removing the seats.
    post(judge, base + "/judge-questions", {"text": "真人裁判历史问题"})
    post(host, base + f"/ai-judges/{ai_judge_id}/questions", {"text": "AI 裁判历史问题"})
    post(host, base + "/start")
    post(host, base + f"/ai/{ai_alias}/answer", {"text": "AI 参赛者历史回答"})

    post(host, base + f"/ai/{ai_alias}/remove")
    post(host, base + f"/judges/{judge_id}/remove")
    post(host, base + f"/ai-judges/{ai_judge_id}/remove")

    view = host.get(base).json()
    assert ai_alias not in {seat["alias"] for seat in view["ais"]}
    assert not view["judges"]
    questions = view["rounds"][0]["questions"]
    assert {q["text"] for q in questions} >= {"真人裁判历史问题", "AI 裁判历史问题"}

    # A removed human judge cannot rejoin this match with the same invite code.
    post(judge, "/api/join", {"code": room["code"], "role": "judge"}, status=403)
    post(host, base + "/judges/assign", {"uid": judge_uid, "label": "重新绑定"}, status=409)
    assert judge.get(base).status_code == 403
    post(judge, base + "/leave", {"match_number": 1, "confirm": True}, status=403)

    post(player, base + "/answers", {"text": "参赛者一回答"})
    post(third, base + "/answers", {"text": "参赛者二回答"})
    revealed = host.get(base).json()["rounds"][0]
    assert revealed["status"] == "revealed"
    assert revealed["answers"][ai_alias]["text"] == "AI 参赛者历史回答"

    with db_open(path) as db:
        ai_player = db.execute(
            "SELECT removed_at FROM ai_players WHERE room_id=? AND alias=?",
            (room["room_id"], ai_alias),
        ).fetchone()
        ai_judge = db.execute(
            "SELECT removed_at FROM ai_judges WHERE room_id=? AND id=?",
            (room["room_id"], ai_judge_id),
        ).fetchone()
        human_judge = db.execute(
            "SELECT left_at,removed_at FROM room_judges WHERE room_id=? AND user_id=?",
            (room["room_id"], judge_id),
        ).fetchone()
        assert ai_player["removed_at"]
        assert ai_judge["removed_at"]
        assert human_judge["left_at"] and human_judge["removed_at"]
        assert db.execute(
            "SELECT COUNT(*) FROM answers WHERE alias=?",
            (ai_alias,),
        ).fetchone()[0] == 1
        assert db.execute(
            "SELECT COUNT(*) FROM ai_judge_questions WHERE ai_judge_id=?",
            (ai_judge_id,),
        ).fetchone()[0] == 1
        assert db.execute(
            "SELECT COUNT(*) FROM judge_questions WHERE judge_user_id=?",
            (judge_id,),
        ).fetchone()[0] == 1




def test_removed_ai_answer_is_preserved_in_round_and_full_logs(lab):
    _, _, _, host, player, third, _, _, base = lab
    alias = post(host, base + "/ai", {"name": "移除后仍应保留的 AI"})["alias"]
    post(host, base + "/question", {"text": "历史回答测试问题"})
    post(host, base + f"/ai/{alias}/answer", {"text": "移除前提交的 AI 历史回答"})
    post(host, base + f"/ai/{alias}/remove")
    post(player, base + "/answers", {"text": "真人参赛者 A 回答"})
    post(third, base + "/answers", {"text": "真人参赛者 B 回答"})

    round_view = host.get(base).json()["rounds"][0]
    assert round_view["status"] == "revealed"
    assert round_view["answers"][alias]["text"] == "移除前提交的 AI 历史回答"

    for client in (host, player, third):
        response = client.get(base + "/rounds/1/log")
        assert response.status_code == 200
        assert f"{alias} · 已移出的 AI 参赛者" in response.text
        assert "移除前提交的 AI 历史回答" in response.text

    post(host, base + "/verdict", {
        "predictions": {"A": "Human", "B": "Human"},
        "confidence": 90,
        "evidence": "只判断仍在场的参赛者。",
    })
    post(host, base + "/reveal")
    for client in (host, player, third):
        response = client.get(base + "/log")
        assert response.status_code == 200
        assert f"{alias} · 已移出的 AI 参赛者" in response.text
        assert "移除前提交的 AI 历史回答" in response.text



def test_seat_removal_waits_for_any_inflight_ai_model_task(lab):
    path, _, _, host, _, third, judge, room, base = lab
    judge_uid = judge.get("/api/me").json()["user"]["uid"]
    judge_id = int(judge_uid[2:])
    alias = post(host, base + "/ai", {"name": "模型任务目标"})
    alias = alias["alias"]
    post(host, base + "/judges/assign", {"uid": judge_uid, "label": "真人裁判"})
    host_id = int(host.get("/api/me").json()["user"]["uid"][2:])
    now = "2026-12-04T00:00:00+00:00"
    with db_open(path) as db:
        db.execute(
            """INSERT INTO model_operation_tasks(
                room_id,match_number,round_number,purpose,target_type,target_key,target_label,
                profile_owner_user_id,trigger_user_id,profile_name,model_name,profile_snapshot_hash,
                state,queued_at,updated_at
            ) VALUES(?,1,1,'answer_generation','ai_player',?,'模型任务目标',?,
                     ?,'测试配置','测试模型','snapshot','queued',?,?)""",
            (room["room_id"], alias, host_id, host_id, now, now),
        )

    # A queued task for one AI seat blocks removal of every seat in the room.
    third_id = int(third.get("/api/me").json()["user"]["uid"][2:])
    post(host, base + f"/members/{third_id}/remove", status=409)
    post(host, base + f"/ai/{alias}/remove", status=409)
    post(host, base + f"/judges/{judge_id}/remove", status=409)

    with db_open(path) as db:
        db.execute(
            "UPDATE model_operation_tasks SET state='failed' WHERE room_id=?",
            (room["room_id"],),
        )
    post(host, base + f"/ai/{alias}/remove")
    post(host, base + f"/judges/{judge_id}/remove")


def test_ai_seat_removal_obeys_minimum_roster(lab):
    _, _, admin, host, player, third, _, room, base = lab
    alias = post(host, base + "/ai", {"name": "AI 参赛席"})["alias"]
    post(host, base + "/question", {"text": "首轮问题"})
    # Two human participants plus the AI seat: removal is allowed and leaves two.
    post(host, base + f"/ai/{alias}/remove")
    assert alias not in {seat["alias"] for seat in host.get(base).json()["ais"]}

    # A separate room with only two active participants must retain both after start.
    other = post(host, "/api/rooms", {"title": "Minimum roster"})
    other_base = f"/api/rooms/{other['room_id']}"
    post(admin, "/api/join", {"code": other["code"]})
    only_ai = post(host, other_base + "/ai", {"name": "唯一 AI"})["alias"]
    post(host, other_base + "/question", {"text": "首轮问题"})
    post(host, other_base + f"/ai/{only_ai}/remove", status=409)


def test_ai_seat_removal_requires_reset_when_prestart_personas_are_frozen(lab):
    _, _, _, host, _, _, _, _, base = lab
    alias = post(host, base + "/ai", {"name": "待移除 AI"})["alias"]
    ai_judge_id = post(host, base + "/ai-judges", {"name": "待移除 AI 裁判"})["id"]

    # Generating questions freezes the first-match AI seat snapshots.
    post(host, base + "/ai-judges/questions/generate")
    assert host.get(base).json()["personas_frozen"]
    post(host, base + f"/ai/{alias}/remove", status=409)
    post(host, base + f"/ai-judges/{ai_judge_id}/remove", status=409)

    post(host, base + "/personas/reset-preparation", {"confirm": True})
    post(host, base + f"/ai/{alias}/remove")
    post(host, base + f"/ai-judges/{ai_judge_id}/remove")


def test_seat_removal_columns_migrate_with_preupgrade_backup(tmp_path):
    path = tmp_path / "seat-removal.sqlite3"
    from app import seed_admin

    seed_admin(path, "admin", "Admin", "admin-password")
    create_app(path)
    with db_open(path) as db:
        for index in ("idx_ai_players_active", "idx_ai_judges_active", "idx_room_judges_active"):
            db.execute(f"DROP INDEX IF EXISTS {index}")
        db.execute("ALTER TABLE ai_players DROP COLUMN removed_at")
        db.execute("ALTER TABLE ai_judges DROP COLUMN removed_at")
        db.execute("ALTER TABLE room_judges DROP COLUMN removed_at")

    create_app(path)
    with db_open(path) as db:
        for table in ("ai_players", "ai_judges", "room_judges"):
            columns = {row["name"] for row in db.execute(f"PRAGMA table_info({table})")}
            assert "removed_at" in columns
    assert list(tmp_path.glob("seat-removal.pre-v1_14-*.sqlite3"))
