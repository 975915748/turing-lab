"""多人图灵测试：单进程 FastAPI + WebSocket + SQLite，支持手动转录与模型 API。"""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import time
from contextlib import contextmanager
from datetime import datetime, timezone, timedelta
from pathlib import Path
from typing import Any, Literal, Optional
from urllib.parse import urlparse

from fastapi import FastAPI, HTTPException, Query, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse
from pydantic import BaseModel, Field, StrictInt
from starlette.staticfiles import StaticFiles

from model_api import (ModelAPIError, chat_completion, decrypt_api_key,
                       encrypt_api_key, has_valid_credential_key, parse_json_object,
                       validate_base_url)
from account_recovery import (generate_recovery_code, normalize_recovery_code,
                              recovery_code_digest, reserve_recovery_attempt,
                              record_recovery_failure)
from points import points_state, settle_match_points
from social import register_social_routes, ensure_app_schema, cleanup_deleted_account
from question_bank import list_questions
from match_orchestration import PersistentWorkflowWorker
from seat_personas import (compose_system_prompt, freeze_match_personas, is_match_persona_frozen,
                            normalize_persona_config, output_token_limit, persona_catalog,
                            persona_config_from_row, revealed_persona_rows,
                            freeze_new_manual_participant_seat)

ROOT = Path(__file__).resolve().parent
DATABASE = ROOT / 'data' / 'game.sqlite3'
COOKIE = 'turing_sid'
MAX_PLAYERS = 8
MAX_ROUNDS = 100
MAX_JUDGES = 12
DURATION_DAYS = 7
WORKFLOW_RETRY_DELAYS = (2, 10)


class ModelCallCancelled(Exception):
    """Queued model work became unauthorized or stale before the provider call began."""

    def __init__(self, reason=''):
        super().__init__(reason)


class ModelRequestLimitReached(Exception):
    """A room has no remaining model-request attempts."""


def utcnow():
    return datetime.now(timezone.utc).isoformat(timespec='seconds')


def hash_password(password: str, salt: Optional[bytes] = None) -> str:
    if len(password) < 8:
        raise ValueError('密码至少需要 8 个字符。')
    salt = salt or secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac('sha256', password.encode('utf-8'), salt, 310_000)
    return f'pbkdf2_sha256$310000${salt.hex()}${digest.hex()}'


def verify_password(password: str, stored: str) -> bool:
    try:
        alg, rounds, salt, checksum = stored.split('$')
        if alg != 'pbkdf2_sha256':
            return False
        calc = hashlib.pbkdf2_hmac('sha256', password.encode('utf-8'), bytes.fromhex(salt), int(rounds))
        return hmac.compare_digest(calc, bytes.fromhex(checksum))
    except (ValueError, TypeError):
        return False


def db_open(path):
    db = sqlite3.connect(str(path), timeout=20, check_same_thread=False)
    db.row_factory = sqlite3.Row
    db.execute('PRAGMA foreign_keys=ON')
    db.execute('PRAGMA busy_timeout=20000')
    return db


def init_db(path):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    # 首次升级旧版数据库前制作一致性快照（SQLite Backup API 兼容 WAL）。
    # 备份位于与数据库相同的本地目录，不会包含在提供给其他人的源码 ZIP 中。
    if path.is_file() and path.stat().st_size > 0:
        with db_open(path) as old:
            old_tables = {row['name'] for row in old.execute(
                "SELECT name FROM sqlite_master WHERE type='table'")}
            room_sql = old.execute("SELECT sql FROM sqlite_master WHERE name='rooms'").fetchone()
            needs_room_ids = bool(room_sql) and 'AUTOINCREMENT' not in room_sql['sql'].upper()
            old_room_columns={x['name'] for x in old.execute('PRAGMA table_info(rooms)')} if 'rooms' in old_tables else set()
            old_round_columns={x['name'] for x in old.execute('PRAGMA table_info(rounds)')} if 'rounds' in old_tables else set()
            old_task_columns={x['name'] for x in old.execute('PRAGMA table_info(model_operation_tasks)')} if 'model_operation_tasks' in old_tables else set()
            old_workflow_columns={x['name'] for x in old.execute('PRAGMA table_info(round_workflows)')} if 'round_workflows' in old_tables else set()
            old_player_columns={x['name'] for x in old.execute('PRAGMA table_info(ai_players)')} if 'ai_players' in old_tables else set()
            old_judge_columns={x['name'] for x in old.execute('PRAGMA table_info(ai_judges)')} if 'ai_judges' in old_tables else set()
            old_room_judge_columns={x['name'] for x in old.execute('PRAGMA table_info(room_judges)')} if 'room_judges' in old_tables else set()
            needs_seat_removal_schema=(
                ('ai_players' in old_tables and 'removed_at' not in old_player_columns) or
                ('ai_judges' in old_tables and 'removed_at' not in old_judge_columns) or
                ('room_judges' in old_tables and 'removed_at' not in old_room_judge_columns))
            old_freeze_columns={x['name'] for x in old.execute('PRAGMA table_info(match_persona_freezes)')} if 'match_persona_freezes' in old_tables else set()
            persona_columns={'persona_preset_id','persona_preset_version','persona_custom_prompt',
                             'persona_output_length','persona_history_rounds','persona_revision'}
            needs_persona_schema=(
                'match_persona_freezes' not in old_tables or 'match_seat_persona_snapshots' not in old_tables or
                'participant_roster_revision' not in old_freeze_columns or
                not persona_columns.issubset(old_player_columns) or
                not persona_columns.issubset(old_judge_columns) or
                not {'persona_snapshot_id','credential_version_hash','credential_version_changed'}.issubset(old_task_columns)
            )
            needs_workflow_schema=(
                'round_workflows' not in old_tables or 'round_timeouts' not in old_tables or
                'round_duration_seconds' not in old_room_columns or
                not {'started_at','duration_seconds','deadline_at','timeout_ended_at'}.issubset(old_round_columns) or
                not {'workflow_id','workflow_generation'}.issubset(old_task_columns) or
                ('round_workflows' in old_tables and 'manual_retry_authorized' not in old_workflow_columns) or
                needs_persona_schema
            )
            needs_community_schema=('rooms' in old_tables and
                not {'public_listing','public_description'}.issubset(old_room_columns))
            needs_recovery_schema=(
                'account_recovery_credentials' not in old_tables or
                'account_recovery_attempts' not in old_tables)
            needs_block_schema='user_blocks' not in old_tables
            if 'users' in old_tables and (
                'model_operation_tasks' not in old_tables or
                ('rooms' in old_tables and 'model_request_limit' not in {
                    x['name'] for x in old.execute('PRAGMA table_info(rooms)')}) or
                'model_profiles' not in old_tables or
                ('model_profiles' in old_tables and 'owner_user_id' not in {
                    x['name'] for x in old.execute('PRAGMA table_info(model_profiles)')}) or
                ('ai_players' in old_tables and 'model_profile_id' not in {
                    x['name'] for x in old.execute('PRAGMA table_info(ai_players)')}) or
                ('ai_judges' in old_tables and 'model_profile_id' not in {
                    x['name'] for x in old.execute('PRAGMA table_info(ai_judges)')}) or
                'room_judges' not in old_tables or 'ai_judges' not in old_tables or
                'legacy_username' not in {x['name'] for x in old.execute('PRAGMA table_info(users)')} or
                'owner_id' not in {x['name'] for x in old.execute('PRAGMA table_info(rooms)')} or
                'deleted_at' not in {x['name'] for x in old.execute('PRAGMA table_info(users)')} or
                needs_room_ids or
                ('members' in old_tables and 'removed_at' not in {
                    x['name'] for x in old.execute('PRAGMA table_info(members)')}) or
                ('answers' in old_tables and 'edited_at' not in {
                    x['name'] for x in old.execute('PRAGMA table_info(answers)')}) or
                needs_workflow_schema or needs_community_schema or needs_seat_removal_schema or
                needs_recovery_schema or needs_block_schema):
                stamp = datetime.now(timezone.utc).strftime('%Y%m%d-%H%M%S')
                backup_tag = ('v1_15' if needs_recovery_schema or needs_block_schema else
                              'v1_14' if needs_seat_removal_schema else
                              'v1_13' if needs_community_schema else
                              'v1_12' if needs_persona_schema else
                              'v1_10' if needs_workflow_schema else
                              'v1_9' if 'model_operation_tasks' not in old_tables or
                                  ('rooms' in old_tables and 'model_request_limit' not in {
                                      x['name'] for x in old.execute('PRAGMA table_info(rooms)')}) else
                              'v1_8' if 'model_profiles' in old_tables and 'owner_user_id' not in {
                                  x['name'] for x in old.execute('PRAGMA table_info(model_profiles)')} else
                              'v1_1' if 'room_judges' not in old_tables else
                              'v1_2' if 'ai_judges' not in old_tables else
                              'v1_3' if ('members' in old_tables and 'removed_at' not in {
                                  x['name'] for x in old.execute('PRAGMA table_info(members)')}) or
                                  ('answers' in old_tables and 'edited_at' not in {
                                      x['name'] for x in old.execute('PRAGMA table_info(answers)')}) else
                              'v1_4' if 'legacy_username' not in {
                                  x['name'] for x in old.execute('PRAGMA table_info(users)')} else
                              'v1_5' if 'deleted_at' not in {
                                  x['name'] for x in old.execute('PRAGMA table_info(users)')} or 'owner_id' not in {
                                  x['name'] for x in old.execute('PRAGMA table_info(rooms)')} else
                              'v1_5_1' if needs_room_ids else 'v1_6')
                backup_path = path.with_name(path.stem + f'.pre-{backup_tag}-{stamp}-{secrets.token_hex(2)}.sqlite3')
                with sqlite3.connect(str(backup_path)) as backup:
                    old.backup(backup)
                print(f'[数据保护] 升级前数据库备份：{backup_path}')
    with db_open(path) as db:
        db.execute('PRAGMA journal_mode=WAL')
        db.executescript('''
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL COLLATE NOCASE,
            legacy_username TEXT UNIQUE COLLATE NOCASE,
            display_name TEXT NOT NULL, pw_hash TEXT NOT NULL, is_admin INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS sessions (
            token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            csrf TEXT NOT NULL, expires_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS login_attempts (
            identity TEXT PRIMARY KEY, failure_count INTEGER NOT NULL,
            first_failed_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS account_recovery_credentials (
            user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
            digest TEXT NOT NULL, created_at TEXT NOT NULL,
            version INTEGER NOT NULL DEFAULT 1 CHECK(version>=1));
        CREATE TABLE IF NOT EXISTS account_recovery_attempts (
            scope TEXT NOT NULL CHECK(scope IN ('uid','ip')),
            identity_hash TEXT NOT NULL, window_started_at TEXT NOT NULL,
            request_count INTEGER NOT NULL DEFAULT 0, failure_count INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY(scope,identity_hash));
        CREATE TABLE IF NOT EXISTS rooms (
            id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, code TEXT NOT NULL UNIQUE,
            judge TEXT NOT NULL DEFAULT '裁判', status TEXT NOT NULL DEFAULT 'open',
            current_round INTEGER NOT NULL DEFAULT 1,
            verdict_json TEXT, verdict_locked_at TEXT, revealed_at TEXT,
            model_request_limit INTEGER,
            round_duration_seconds INTEGER,
            public_listing INTEGER NOT NULL DEFAULT 0,
            public_description TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS members (
            room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            alias TEXT NOT NULL, joined_at TEXT NOT NULL,
            PRIMARY KEY (room_id,user_id), UNIQUE(room_id,alias));
        CREATE TABLE IF NOT EXISTS ai_players (
            room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
            alias TEXT NOT NULL, name TEXT NOT NULL,
            persona_preset_id TEXT NOT NULL DEFAULT 'default',
            persona_preset_version INTEGER NOT NULL DEFAULT 1,
            persona_custom_prompt TEXT NOT NULL DEFAULT '',
            persona_output_length TEXT NOT NULL DEFAULT 'default',
            persona_history_rounds INTEGER NOT NULL DEFAULT 5,
            persona_revision INTEGER NOT NULL DEFAULT 1,
            removed_at TEXT,
            PRIMARY KEY(room_id,alias));
        CREATE TABLE IF NOT EXISTS rounds (
            id INTEGER PRIMARY KEY, room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
            number INTEGER NOT NULL, question TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'draft', created_at TEXT NOT NULL,
            revealed_at TEXT, started_at TEXT, duration_seconds INTEGER,
            deadline_at TEXT, timeout_ended_at TEXT, UNIQUE(room_id,number));
        CREATE TABLE IF NOT EXISTS round_timeouts (
            round_id INTEGER NOT NULL REFERENCES rounds(id) ON DELETE CASCADE,
            alias TEXT NOT NULL, timed_out_at TEXT NOT NULL,
            PRIMARY KEY(round_id,alias));
        CREATE TABLE IF NOT EXISTS answers (
            id INTEGER PRIMARY KEY, round_id INTEGER NOT NULL REFERENCES rounds(id) ON DELETE CASCADE,
            alias TEXT NOT NULL, text TEXT NOT NULL, submitted_at TEXT NOT NULL,
            UNIQUE(round_id,alias));
        CREATE TABLE IF NOT EXISTS suggestions (
            id INTEGER PRIMARY KEY, room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
            round_number INTEGER NOT NULL, sender_id INTEGER NOT NULL REFERENCES users(id),
            text TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS chat_messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
            match_number INTEGER NOT NULL,
            sender_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            sender_uid TEXT NOT NULL, sender_name TEXT NOT NULL,
            text TEXT NOT NULL, created_at TEXT NOT NULL, client_message_id TEXT);
        CREATE INDEX IF NOT EXISTS idx_chat_messages_room_match
            ON chat_messages(room_id,match_number,id);
        CREATE TABLE IF NOT EXISTS events (
            id INTEGER PRIMARY KEY, room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
            round_number INTEGER NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL,
            text TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS room_judges (
            room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            label TEXT NOT NULL, created_at TEXT NOT NULL,
            removed_at TEXT,
            PRIMARY KEY (room_id,user_id));
        CREATE TABLE IF NOT EXISTS judge_questions (
            id INTEGER PRIMARY KEY, room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
            round_number INTEGER NOT NULL, judge_user_id INTEGER NOT NULL REFERENCES users(id),
            text TEXT NOT NULL, created_at TEXT NOT NULL,
            UNIQUE(room_id,round_number,judge_user_id));
        CREATE TABLE IF NOT EXISTS judge_verdicts (
            room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
            judge_user_id INTEGER NOT NULL REFERENCES users(id),
            verdict_json TEXT NOT NULL, locked_at TEXT NOT NULL,
            PRIMARY KEY(room_id,judge_user_id));
        -- AI 裁判不创建登录账户，所有读写由管理员代理。
        CREATE TABLE IF NOT EXISTS ai_judges (
            id INTEGER PRIMARY KEY,
            room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
            label TEXT NOT NULL, created_at TEXT NOT NULL,
            persona_preset_id TEXT NOT NULL DEFAULT 'balanced',
            persona_preset_version INTEGER NOT NULL DEFAULT 1,
            persona_custom_prompt TEXT NOT NULL DEFAULT '',
            persona_output_length TEXT NOT NULL DEFAULT 'default',
            persona_history_rounds INTEGER NOT NULL DEFAULT 5,
            persona_revision INTEGER NOT NULL DEFAULT 1,
            removed_at TEXT);
        CREATE TABLE IF NOT EXISTS model_profiles (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            legacy_room_id INTEGER, ownership_issue TEXT,
            name TEXT NOT NULL, base_url TEXT NOT NULL, model TEXT NOT NULL,
            api_key_encrypted TEXT NOT NULL, temperature REAL NOT NULL DEFAULT 0.7,
            max_tokens INTEGER NOT NULL DEFAULT 2048, timeout_seconds INTEGER NOT NULL DEFAULT 60,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS ai_judge_questions (
            id INTEGER PRIMARY KEY,
            room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
            round_number INTEGER NOT NULL,
            ai_judge_id INTEGER NOT NULL REFERENCES ai_judges(id) ON DELETE CASCADE,
            text TEXT NOT NULL, created_at TEXT NOT NULL,
            UNIQUE(room_id,round_number,ai_judge_id));
        CREATE TABLE IF NOT EXISTS ai_judge_verdicts (
            room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
            ai_judge_id INTEGER NOT NULL REFERENCES ai_judges(id) ON DELETE CASCADE,
            verdict_json TEXT NOT NULL, locked_at TEXT NOT NULL,
            PRIMARY KEY(room_id,ai_judge_id));
        CREATE TABLE IF NOT EXISTS ai_answer_revisions (
            id INTEGER PRIMARY KEY, room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
            round_number INTEGER NOT NULL, alias TEXT NOT NULL,
            previous_text TEXT NOT NULL, replacement_text TEXT NOT NULL, changed_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS packets (
            id INTEGER PRIMARY KEY, room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
            through_round INTEGER NOT NULL, version INTEGER NOT NULL, content TEXT NOT NULL,
            sha256 TEXT NOT NULL, created_at TEXT NOT NULL, sent_at TEXT,
            UNIQUE(room_id,through_round,version));
        CREATE TABLE IF NOT EXISTS round_workflows (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
            match_number INTEGER NOT NULL, round_number INTEGER NOT NULL,
            mode TEXT NOT NULL CHECK(mode IN ('start','prepare_only')),
            requester_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            requester_uid TEXT NOT NULL,
            idempotency_key TEXT NOT NULL,
            include_ai_questions INTEGER NOT NULL DEFAULT 1,
            roster_revision TEXT NOT NULL, input_revision TEXT,
            state TEXT NOT NULL CHECK(state IN
                ('queued','generating_questions','starting_round','generating_answers',
                 'waiting_input','blocked','failed','completed','cancelled','stale')),
            stage TEXT NOT NULL DEFAULT 'queued', waiting_reason TEXT, error_message TEXT,
            execution_generation INTEGER NOT NULL DEFAULT 0,
            worker_token TEXT, worker_started_at TEXT,
            allow_unknown_retry INTEGER NOT NULL DEFAULT 0,
            manual_retry_authorized INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT,
            UNIQUE(room_id,match_number,round_number,idempotency_key));
        CREATE UNIQUE INDEX IF NOT EXISTS idx_round_workflows_active
            ON round_workflows(room_id,match_number,round_number)
            WHERE state IN ('queued','generating_questions','starting_round','generating_answers',
                            'waiting_input','blocked','failed');
        CREATE INDEX IF NOT EXISTS idx_round_workflows_room
            ON round_workflows(room_id,match_number,round_number,id DESC);
        CREATE TABLE IF NOT EXISTS model_operation_tasks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            room_id INTEGER REFERENCES rooms(id) ON DELETE CASCADE,
            match_number INTEGER, round_number INTEGER,
            purpose TEXT NOT NULL, target_type TEXT NOT NULL, target_key TEXT NOT NULL,
            target_label TEXT NOT NULL,
            profile_id INTEGER, profile_owner_user_id INTEGER NOT NULL, trigger_user_id INTEGER NOT NULL,
            profile_name TEXT NOT NULL, model_name TEXT NOT NULL, profile_snapshot_hash TEXT NOT NULL,
            context_revision TEXT,
            state TEXT NOT NULL CHECK(state IN
                ('queued','requesting','completed','failed','blocked','stale','interrupted')),
            retry_of INTEGER REFERENCES model_operation_tasks(id) ON DELETE SET NULL,
            workflow_id INTEGER REFERENCES round_workflows(id) ON DELETE SET NULL,
            workflow_generation INTEGER,
            persona_snapshot_id INTEGER,
            credential_version_hash TEXT,
            credential_version_changed INTEGER NOT NULL DEFAULT 0,
            idempotency_key TEXT,
            queued_at TEXT NOT NULL, request_started_at TEXT, request_finished_at TEXT,
            finished_at TEXT, queue_ms INTEGER, duration_ms INTEGER,
            request_succeeded INTEGER, result_applied INTEGER NOT NULL DEFAULT 0,
            usage_known INTEGER NOT NULL DEFAULT 0,
            prompt_tokens INTEGER, completion_tokens INTEGER, total_tokens INTEGER,
            error_message TEXT, updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS match_persona_freezes (
            room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
            match_number INTEGER NOT NULL,
            frozen_at TEXT NOT NULL,
            source TEXT NOT NULL,
            participant_roster_revision TEXT,
            PRIMARY KEY(room_id,match_number));
        CREATE TABLE IF NOT EXISTS match_seat_persona_snapshots (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
            match_number INTEGER NOT NULL,
            seat_type TEXT NOT NULL CHECK(seat_type IN ('participant','judge')),
            seat_key TEXT NOT NULL, seat_label TEXT NOT NULL,
            config_json TEXT NOT NULL, model_json TEXT,
            config_hash TEXT NOT NULL, frozen_at TEXT NOT NULL,
            UNIQUE(room_id,match_number,seat_type,seat_key));
        CREATE INDEX IF NOT EXISTS idx_model_operations_room_match_round
            ON model_operation_tasks(room_id,match_number,round_number,id DESC);
        CREATE INDEX IF NOT EXISTS idx_model_operations_owner
            ON model_operation_tasks(profile_owner_user_id,id DESC);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_model_operations_active_room_target
            ON model_operation_tasks(room_id,match_number,round_number,purpose,target_type,target_key)
            WHERE room_id IS NOT NULL AND state IN ('queued','requesting');
        CREATE UNIQUE INDEX IF NOT EXISTS idx_model_operations_active_profile_test
            ON model_operation_tasks(profile_owner_user_id,profile_id)
            WHERE purpose='connection_test' AND state IN ('queued','requesting');
        CREATE TABLE IF NOT EXISTS model_operation_idempotency (
            scope_key TEXT NOT NULL,
            idempotency_key TEXT NOT NULL,
            request_fingerprint TEXT NOT NULL,
            operation_id INTEGER NOT NULL REFERENCES model_operation_tasks(id) ON DELETE CASCADE,
            created_at TEXT NOT NULL,
            PRIMARY KEY(scope_key,idempotency_key)
        );
        CREATE INDEX IF NOT EXISTS idx_model_operation_idempotency_operation
            ON model_operation_idempotency(operation_id);
        ''')
        if 'model_profile_id' not in {x['name'] for x in db.execute('PRAGMA table_info(ai_players)')}:
            db.execute('ALTER TABLE ai_players ADD COLUMN model_profile_id INTEGER REFERENCES model_profiles(id) ON DELETE SET NULL')
        if 'model_profile_id' not in {x['name'] for x in db.execute('PRAGMA table_info(ai_judges)')}:
            db.execute('ALTER TABLE ai_judges ADD COLUMN model_profile_id INTEGER REFERENCES model_profiles(id) ON DELETE SET NULL')
        for table, default_preset in (('ai_players','default'),('ai_judges','balanced')):
            columns={x['name'] for x in db.execute(f'PRAGMA table_info({table})')}
            definitions=(
                ('persona_preset_id',f"TEXT NOT NULL DEFAULT '{default_preset}'"),
                ('persona_preset_version','INTEGER NOT NULL DEFAULT 1'),
                ('persona_custom_prompt',"TEXT NOT NULL DEFAULT ''"),
                ('persona_output_length',"TEXT NOT NULL DEFAULT 'default'"),
                ('persona_history_rounds','INTEGER NOT NULL DEFAULT 5'),
                ('persona_revision','INTEGER NOT NULL DEFAULT 1'),
            )
            for column, definition in definitions:
                if column not in columns:
                    db.execute(f'ALTER TABLE {table} ADD COLUMN {column} {definition}')
        if 'removed_at' not in {x['name'] for x in db.execute('PRAGMA table_info(members)')}:
            db.execute('ALTER TABLE members ADD COLUMN removed_at TEXT')
        for table in ('ai_players','ai_judges','room_judges'):
            if 'removed_at' not in {x['name'] for x in db.execute(f'PRAGMA table_info({table})')}:
                db.execute(f'ALTER TABLE {table} ADD COLUMN removed_at TEXT')
        db.execute('CREATE INDEX IF NOT EXISTS idx_ai_players_active ON ai_players(room_id,removed_at,alias)')
        db.execute('CREATE INDEX IF NOT EXISTS idx_ai_judges_active ON ai_judges(room_id,removed_at,id)')
        db.execute('CREATE INDEX IF NOT EXISTS idx_room_judges_active ON room_judges(room_id,removed_at,user_id)')
        if 'client_message_id' not in {x['name'] for x in db.execute('PRAGMA table_info(chat_messages)')}:
            db.execute('ALTER TABLE chat_messages ADD COLUMN client_message_id TEXT')
        db.execute('''CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_messages_client_message
            ON chat_messages(room_id,match_number,sender_user_id,client_message_id)
            WHERE client_message_id IS NOT NULL''')
        if 'edited_at' not in {x['name'] for x in db.execute('PRAGMA table_info(answers)')}:
            db.execute('ALTER TABLE answers ADD COLUMN edited_at TEXT')
        round_columns={x['name'] for x in db.execute('PRAGMA table_info(rounds)')}
        for column, definition in (('started_at','TEXT'),('duration_seconds','INTEGER'),
                                   ('deadline_at','TEXT'),('timeout_ended_at','TEXT')):
            if column not in round_columns:
                db.execute(f'ALTER TABLE rounds ADD COLUMN {column} {definition}')
        freeze_columns={x['name'] for x in db.execute('PRAGMA table_info(match_persona_freezes)')}
        if 'participant_roster_revision' not in freeze_columns:
            db.execute('ALTER TABLE match_persona_freezes ADD COLUMN participant_roster_revision TEXT')
        task_columns={x['name'] for x in db.execute('PRAGMA table_info(model_operation_tasks)')}
        if 'workflow_id' not in task_columns:
            db.execute('ALTER TABLE model_operation_tasks ADD COLUMN workflow_id INTEGER REFERENCES round_workflows(id) ON DELETE SET NULL')
        if 'workflow_generation' not in task_columns:
            db.execute('ALTER TABLE model_operation_tasks ADD COLUMN workflow_generation INTEGER')
        if 'persona_snapshot_id' not in task_columns:
            db.execute('ALTER TABLE model_operation_tasks ADD COLUMN persona_snapshot_id INTEGER')
        if 'credential_version_hash' not in task_columns:
            db.execute('ALTER TABLE model_operation_tasks ADD COLUMN credential_version_hash TEXT')
        if 'credential_version_changed' not in task_columns:
            db.execute('ALTER TABLE model_operation_tasks ADD COLUMN credential_version_changed INTEGER NOT NULL DEFAULT 0')
        workflow_columns={x['name'] for x in db.execute('PRAGMA table_info(round_workflows)')}
        if 'manual_retry_authorized' not in workflow_columns:
            db.execute('ALTER TABLE round_workflows ADD COLUMN manual_retry_authorized INTEGER NOT NULL DEFAULT 0')
        if 'legacy_username' not in {x['name'] for x in db.execute('PRAGMA table_info(users)')}:
            migrate_user_accounts(db)
        if 'owner_id' not in {x['name'] for x in db.execute('PRAGMA table_info(rooms)')}:
            db.execute('ALTER TABLE rooms ADD COLUMN owner_id INTEGER REFERENCES users(id)')
            db.execute('UPDATE rooms SET owner_id=(SELECT MIN(id) FROM users WHERE is_admin=1)')
        if 'match_number' not in {x['name'] for x in db.execute('PRAGMA table_info(rooms)')}:
            db.execute('ALTER TABLE rooms ADD COLUMN match_number INTEGER NOT NULL DEFAULT 1')
        if 'records_deleted' not in {x['name'] for x in db.execute('PRAGMA table_info(rooms)')}:
            db.execute('ALTER TABLE rooms ADD COLUMN records_deleted INTEGER NOT NULL DEFAULT 0')
        if 'model_request_limit' not in {x['name'] for x in db.execute('PRAGMA table_info(rooms)')}:
            db.execute('ALTER TABLE rooms ADD COLUMN model_request_limit INTEGER')
        if 'round_duration_seconds' not in {x['name'] for x in db.execute('PRAGMA table_info(rooms)')}:
            db.execute('ALTER TABLE rooms ADD COLUMN round_duration_seconds INTEGER')
        room_columns={x['name'] for x in db.execute('PRAGMA table_info(rooms)')}
        if 'public_listing' not in room_columns:
            db.execute('ALTER TABLE rooms ADD COLUMN public_listing INTEGER NOT NULL DEFAULT 0')
        if 'public_description' not in room_columns:
            db.execute("ALTER TABLE rooms ADD COLUMN public_description TEXT NOT NULL DEFAULT ''")
        if 'deleted_at' not in {x['name'] for x in db.execute('PRAGMA table_info(users)')}:
            db.execute('ALTER TABLE users ADD COLUMN deleted_at TEXT')
        room_sql = db.execute("SELECT sql FROM sqlite_master WHERE name='rooms'").fetchone()['sql']
        if 'AUTOINCREMENT' not in room_sql.upper():
            migrate_room_ids(db,room_sql)
        migrate_model_profiles(db)
        # Never replay a possibly billed request after restart. First check whether
        # its match context or target content already changed while the process was down.
        interrupted_at=datetime.now(timezone.utc).isoformat(timespec='milliseconds')
        unfinished=db.execute("""SELECT * FROM model_operation_tasks
            WHERE state IN ('queued','requesting') ORDER BY id""").fetchall()
        for task in unfinished:
            # A workflow-owned queued task has not reached the provider and is safe
            # to resume. A requesting task is ambiguous and must never be replayed.
            if task['workflow_id'] is not None and task['state']=='queued' and not task['request_started_at']:
                continue
            next_state='interrupted'
            message='服务重启，无法确认请求是否完成；请先核对比赛内容再重试。'
            if task['room_id'] is not None:
                room=db.execute('SELECT * FROM rooms WHERE id=?',(task['room_id'],)).fetchone()
                stale=not room or room['match_number']!=task['match_number'] or room['current_round']!=task['round_number']
                if not stale and task['purpose']=='judge_question':
                    stale=bool(db.execute('''SELECT 1 FROM ai_judge_questions
                        WHERE room_id=? AND round_number=? AND ai_judge_id=?''',
                        (task['room_id'],task['round_number'],int(task['target_key']))).fetchone())
                    stale=stale or room['status']!='open'
                elif not stale and task['purpose']=='ai_answer':
                    round_row=db.execute('SELECT id,question,status FROM rounds WHERE room_id=? AND number=?',
                                          (task['room_id'],task['round_number'])).fetchone()
                    stale=bool(not round_row or round_row['status']!='collecting' or
                        db.execute('SELECT 1 FROM answers WHERE round_id=? AND alias=?',
                                   (round_row['id'],task['target_key'])).fetchone())
                elif not stale and task['purpose']=='judge_verdict':
                    stale=bool(db.execute('SELECT 1 FROM ai_judge_verdicts WHERE room_id=? AND ai_judge_id=?',
                                          (task['room_id'],int(task['target_key']))).fetchone())
                    stale=stale or room['status']!='open'
                if stale:
                    next_state='stale'
                    message='服务重启时发现目标内容已完成或比赛上下文已变化；旧任务已作废。'
            db.execute('''UPDATE model_operation_tasks SET state=?,finished_at=?,updated_at=?,
                error_message=? WHERE id=? AND state IN ('queued','requesting')''',
                (next_state,interrupted_at,interrupted_at,message,task['id']))
        # Recover durable workflows only after individual model attempts have been
        # classified. Unknown provider outcomes pause for explicit manager review.
        workflows=db.execute("""SELECT * FROM round_workflows
            WHERE state IN ('queued','generating_questions','starting_round','generating_answers')
            ORDER BY id""").fetchall()
        for workflow in workflows:
            room=db.execute('SELECT * FROM rooms WHERE id=?',(workflow['room_id'],)).fetchone()
            stale=(not room or room['status']!='open' or room['match_number']!=workflow['match_number']
                   or room['current_round']!=workflow['round_number'])
            if stale:
                db.execute("""UPDATE round_workflows SET state='stale',stage='stale',
                    waiting_reason=NULL,error_message=?,worker_token=NULL,finished_at=?,updated_at=?
                    WHERE id=?""",('服务重启时发现房间、场次或轮次已变化；旧工作流已作废。',
                                     interrupted_at,interrupted_at,workflow['id']))
                continue
            unknown=db.execute("""SELECT id FROM model_operation_tasks
                WHERE workflow_id=? AND state='interrupted' ORDER BY id""",(workflow['id'],)).fetchall()
            if unknown:
                db.execute("""UPDATE round_workflows SET state='waiting_input',stage='waiting_input',
                    waiting_reason=?,error_message=NULL,worker_token=NULL,finished_at=NULL,updated_at=?
                    WHERE id=?""",('服务重启时有模型请求结果未知。请核对比赛内容后，由房主明确确认是否重试；再次请求可能产生费用。',
                                     interrupted_at,workflow['id']))
            else:
                db.execute("""UPDATE round_workflows SET state='queued',stage='queued',
                    worker_token=NULL,worker_started_at=NULL,updated_at=? WHERE id=?""",
                    (interrupted_at,workflow['id']))
        ensure_app_schema(db, utcnow())


def migrate_model_profiles(db):
    """Move room-scoped profiles to their original room owner's account without changing IDs."""
    columns={row['name'] for row in db.execute('PRAGMA table_info(model_profiles)')}
    if 'owner_user_id' in columns:
        db.execute('CREATE INDEX IF NOT EXISTS idx_model_profiles_owner ON model_profiles(owner_user_id,id)')
        return
    if 'room_id' not in columns:
        raise sqlite3.DatabaseError('model_profiles 表结构无法识别，已停止迁移。')
    db.commit()
    db.execute('PRAGMA foreign_keys=OFF')
    try:
        db.execute('BEGIN IMMEDIATE')
        db.execute('''CREATE TABLE model_profiles_user_upgrade (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            legacy_room_id INTEGER, ownership_issue TEXT,
            name TEXT NOT NULL, base_url TEXT NOT NULL, model TEXT NOT NULL,
            api_key_encrypted TEXT NOT NULL, temperature REAL NOT NULL DEFAULT 0.7,
            max_tokens INTEGER NOT NULL DEFAULT 2048, timeout_seconds INTEGER NOT NULL DEFAULT 60,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL)''')
        db.execute('''INSERT INTO model_profiles_user_upgrade
            (id,owner_user_id,legacy_room_id,ownership_issue,name,base_url,model,api_key_encrypted,
             temperature,max_tokens,timeout_seconds,created_at,updated_at)
            SELECT mp.id,
                CASE WHEN r.owner_id IS NOT NULL AND u.id IS NOT NULL AND u.deleted_at IS NULL
                     THEN r.owner_id ELSE NULL END,
                mp.room_id,
                CASE WHEN r.id IS NULL THEN 'legacy_room_missing'
                     WHEN r.owner_id IS NULL THEN 'legacy_owner_missing'
                     WHEN u.id IS NULL OR u.deleted_at IS NOT NULL THEN 'legacy_owner_deleted'
                     ELSE NULL END,
                mp.name,mp.base_url,mp.model,mp.api_key_encrypted,mp.temperature,
                mp.max_tokens,mp.timeout_seconds,mp.created_at,mp.updated_at
            FROM model_profiles mp
            LEFT JOIN rooms r ON r.id=mp.room_id
            LEFT JOIN users u ON u.id=r.owner_id''')
        db.execute('DROP TABLE model_profiles')
        db.execute('ALTER TABLE model_profiles_user_upgrade RENAME TO model_profiles')
        db.execute('CREATE INDEX IF NOT EXISTS idx_model_profiles_owner ON model_profiles(owner_user_id,id)')
        problems=db.execute('''SELECT id,legacy_room_id,ownership_issue FROM model_profiles
            WHERE owner_user_id IS NULL ORDER BY id''').fetchall()
        violations=db.execute('PRAGMA foreign_key_check').fetchall()
        if violations:
            raise sqlite3.IntegrityError('个人模型配置迁移未通过外键检查，已回滚。')
        db.commit()
        for row in problems:
            print(f'[数据迁移] 模型配置 {row["id"]}（原房间 {row["legacy_room_id"]}）无法自动归属：{row["ownership_issue"]}；已保留并停用。')
    except Exception:
        db.rollback()
        raise
    finally:
        db.execute('PRAGMA foreign_keys=ON')


def migrate_room_ids(db, definition):
    """保留原房间和所有子表，使删除的房间编号不再被新房间复用。"""
    db.commit()
    db.execute('PRAGMA foreign_keys=OFF')
    try:
        db.execute('BEGIN IMMEDIATE')
        schema = 'CREATE TABLE rooms_id_upgrade ' + definition[definition.index('('):]
        schema = re.sub(r'\bid INTEGER PRIMARY KEY\b', 'id INTEGER PRIMARY KEY AUTOINCREMENT',
                        schema, count=1, flags=re.IGNORECASE)
        db.execute(schema)
        db.execute('INSERT INTO rooms_id_upgrade SELECT * FROM rooms')
        db.execute('DROP TABLE rooms')
        db.execute('ALTER TABLE rooms_id_upgrade RENAME TO rooms')
        if db.execute('PRAGMA foreign_key_check').fetchone():
            raise sqlite3.IntegrityError('房间编号升级未通过外键检查，已停止迁移。')
        db.commit()
    except Exception:
        db.rollback()
        raise
    finally:
        db.execute('PRAGMA foreign_keys=ON')


def migrate_user_accounts(db):
    """在同一个事务中移除用户名唯一约束，保留主键和所有外键引用。"""
    db.commit()
    # SQLite 必须在事务外关闭此连接的外键，才能安全替换被引用的 users 表。
    db.execute('PRAGMA foreign_keys=OFF')
    try:
        db.execute('BEGIN IMMEDIATE')
        db.execute('''CREATE TABLE users_uid_upgrade (
            id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL COLLATE NOCASE,
            legacy_username TEXT UNIQUE COLLATE NOCASE,
            display_name TEXT NOT NULL, pw_hash TEXT NOT NULL, is_admin INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL)''')
        db.execute('''INSERT INTO users_uid_upgrade
            (id,username,legacy_username,display_name,pw_hash,is_admin,created_at)
            SELECT id,username,username,display_name,pw_hash,is_admin,created_at FROM users''')
        db.execute('DROP TABLE users')
        db.execute('ALTER TABLE users_uid_upgrade RENAME TO users')
        if db.execute('PRAGMA foreign_key_check').fetchone():
            raise sqlite3.IntegrityError('账号升级未通过外键检查，已停止迁移。')
        db.commit()
    except Exception:
        db.rollback()
        raise
    finally:
        db.execute('PRAGMA foreign_keys=ON')


def user_uid(user_id):
    return f'TL{user_id:08d}'


def lookup_account(db, uid=None, username=None):
    """显式区分 UID 与旧登录名，避免旧用户名形似 UID 时选错账号。"""
    if (uid is None) == (username is None):
        raise HTTPException(422, '请提供 UID 或旧登录名中的一项。')
    if uid is not None:
        value = uid.strip().upper()
        if not re.fullmatch(r'TL[0-9]{8,19}', value):
            return None
        user_id = int(value[2:])
        if not 1 <= user_id <= 9223372036854775807 or user_uid(user_id) != value:
            return None
        return db.execute('SELECT * FROM users WHERE id=? AND deleted_at IS NULL', (user_id,)).fetchone()
    return db.execute('SELECT * FROM users WHERE legacy_username=? AND deleted_at IS NULL', (username.strip(),)).fetchone()


def seed_admin(path, username, display, password):
    """首次初始化唯一管理员；不会重置已存在的管理员密码。"""
    init_db(path)
    with db_open(path) as db:
        if db.execute('SELECT 1 FROM users WHERE is_admin=1').fetchone():
            return False
        if not re.fullmatch(r'[A-Za-z0-9_]{3,30}', username):
            raise ValueError('管理员登录名须为 3–30 位英文、数字或下划线。')
        db.execute('INSERT INTO users (username,legacy_username,display_name,pw_hash,is_admin,created_at) VALUES (?,?,?,?,?,?)',
                   (username, username, display, hash_password(password), 1, utcnow()))
        return True


class LoginData(BaseModel):
    uid: Optional[str] = Field(default=None, min_length=1, max_length=40)
    username: Optional[str] = Field(default=None, min_length=3, max_length=30)
    password: str = Field(min_length=1, max_length=200)


class RegisterData(BaseModel, extra='forbid'):
    username: str = Field(min_length=1, max_length=40)
    password: str = Field(min_length=1, max_length=200)
    display_name: Optional[str] = Field(default=None, min_length=1, max_length=40)
    code: Optional[str] = Field(default=None, min_length=6, max_length=20)


class CodeData(BaseModel):
    code: str = Field(min_length=6, max_length=20)
    role: Literal['player', 'judge'] = 'player'


class MatchActionData(BaseModel):
    match_number: int = Field(ge=1)
    confirm: Literal[True]


class ConfirmData(BaseModel):
    confirm: Literal[True]


class PasswordResetData(ConfirmData):
    password: str = Field(min_length=8, max_length=200)


class RoomData(BaseModel):
    title: str = Field(min_length=1, max_length=80)
    judge: str = Field(default='裁判', min_length=1, max_length=40)
    public_listing: bool = False
    public_description: str = Field(default='', max_length=160)


class RoomVisibilityData(BaseModel, extra='forbid'):
    public_listing: bool
    public_description: str = Field(default='', max_length=160)


class PublicJoinData(BaseModel, extra='forbid'):
    role: Literal['player','judge']


class AIData(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    model_profile_id: Optional[int] = Field(default=None, ge=1)


class ModelProfileData(BaseModel, extra='forbid'):
    name: str = Field(min_length=1, max_length=60)
    base_url: str = Field(min_length=8, max_length=500)
    model: str = Field(min_length=1, max_length=120)
    api_key: Optional[str] = Field(default=None, max_length=2000)
    temperature: float = Field(default=0.7, ge=0, le=2)
    max_tokens: int = Field(default=2048, ge=64, le=8192)
    timeout_seconds: int = Field(default=60, ge=10, le=120)


async def validate_personal_model_base_url(value: str) -> str:
    try:
        return await asyncio.to_thread(validate_base_url, value)
    except ModelAPIError as exc:
        raise HTTPException(422, str(exc), headers={'X-Validation-Field': 'base_url'}) from exc


class ProfileNameData(BaseModel, extra='forbid'):
    display_name: str = Field(min_length=1, max_length=40)


class ChangePasswordData(BaseModel, extra='forbid'):
    current_password: str = Field(min_length=1, max_length=200)
    new_password: str = Field(min_length=8, max_length=200)
    confirm_password: str = Field(min_length=8, max_length=200)


class RecoveryCredentialData(BaseModel):
    # Any + manual validation avoids FastAPI echoing submitted passwords in 422 bodies.
    current_password: Any = None


class AccountRecoveryResetData(BaseModel):
    # Sensitive fields are validated in the route so validation errors never echo them.
    uid: Any = None
    recovery_code: Any = None
    new_password: Any = None
    confirm_password: Any = None


class ModelBindingData(BaseModel, extra='forbid'):
    model_profile_id: Optional[int] = Field(default=None, ge=1)
    keep_existing: bool = False


class SeatPersonaData(BaseModel, extra='forbid'):
    preset_id: str = Field(min_length=1, max_length=40)
    custom_system_prompt: str = Field(default='', max_length=8000)
    output_length: Literal['default','short','medium','long'] = 'default'
    history_rounds: StrictInt = Field(default=5, ge=0, le=100)


class PersonaResetData(ConfirmData):
    pass


class ModelRequestLimitData(BaseModel, extra='forbid'):
    limit: Optional[int] = Field(default=None, ge=1, le=1000000)


class RoundTimerData(BaseModel, extra='forbid'):
    seconds: Optional[int] = Field(default=None, ge=30, le=3600)


class RoundWorkflowData(BaseModel, extra='forbid'):
    match_number: int = Field(ge=1)
    round_number: int = Field(ge=1)
    include_ai_questions: bool = True
    mode: Literal['start', 'prepare_only'] = 'start'


class WorkflowResumeData(BaseModel, extra='forbid'):
    confirm_unknown_attempts: bool = False


class ChatMessageData(BaseModel, extra='forbid'):
    match_number: int = Field(ge=1)
    text: str = Field(min_length=1, max_length=2000)
    client_message_id: Optional[str] = Field(default=None, min_length=1, max_length=128)


class JudgeAccountData(BaseModel):
    username: str = Field(min_length=1, max_length=40)
    display_name: str = Field(min_length=1, max_length=40)
    password: str = Field(min_length=8, max_length=200)


class ExistingJudgeData(BaseModel):
    uid: Optional[str] = Field(default=None, min_length=1, max_length=40)
    username: Optional[str] = Field(default=None, min_length=3, max_length=30)
    label: str = Field(min_length=1, max_length=40)


class AIAnswerEditData(BaseModel):
    text: str = Field(min_length=1, max_length=12000)


class TextData(BaseModel):
    text: str = Field(min_length=1, max_length=12000)


class VerdictData(BaseModel):
    predictions: dict[str, str]
    evidence: str = Field(min_length=1, max_length=5000)
    confidence: int = Field(ge=0, le=100)
    weakness: str = Field(default='', max_length=5000)
    possible_error: str = Field(default='', max_length=5000)


def norm_text(value, max_len):
    value = value.strip()
    if not value or len(value) > max_len:
        raise HTTPException(422, f'内容需要 1～{max_len} 字。')
    return value


def model_profile_credential_status(profile):
    if not profile.get('owner_user_id') or profile.get('ownership_issue') or profile.get('owner_deleted_at'):
        return 'owner_unavailable'
    encrypted=profile.get('api_key_encrypted') or ''
    if not encrypted:
        return 'missing'
    if not has_valid_credential_key():
        return 'key_unavailable'
    try:
        decrypt_api_key(encrypted)
    except ModelAPIError:
        return 'needs_repair'
    return 'ok'


def model_profile_view(profile, *, include_base_url=True):
    data={'id':profile['id'],'name':profile['name'],'model':profile['model'],
          'temperature':profile['temperature'],'max_tokens':profile['max_tokens'],
          'timeout_seconds':profile['timeout_seconds'],
          'has_api_key':bool(profile['api_key_encrypted']),
          'credential_status':model_profile_credential_status(profile),
          'updated_at':profile['updated_at']}
    if include_base_url:
        data['base_url']=profile['base_url']
    return data


def require_owned_model_profile(db, profile_id, user_id):
    row=db.execute('''SELECT mp.*,u.deleted_at AS owner_deleted_at FROM model_profiles mp
        LEFT JOIN users u ON u.id=mp.owner_user_id
        WHERE mp.id=? AND mp.owner_user_id=?''',(profile_id,user_id)).fetchone()
    if not row or row['ownership_issue']:
        raise HTTPException(404,'模型配置不存在或不属于当前账号。')
    profile=dict(row)
    if profile['owner_deleted_at'] is not None:
        raise HTTPException(403,'模型配置所属账号已停用。')
    status=model_profile_credential_status(profile)
    if status!='ok':
        raise HTTPException(503,'此模型配置的 API Key 不可用，请在个人中心修复后重试。')
    return profile



def model_call_actor_valid(db, room_id, user_id, session_hash):
    actor=db.execute('''SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id
        WHERE s.token_hash=? AND s.user_id=? AND s.expires_at>? AND u.deleted_at IS NULL''',
        (session_hash,user_id,utcnow())).fetchone()
    room=db.execute('SELECT * FROM rooms WHERE id=?',(room_id,)).fetchone()
    return bool(actor and room and can_manage_room(room,dict(actor)))


def model_profile_owner_active(db, profile_id):
    return bool(db.execute('''SELECT 1 FROM model_profiles mp JOIN users u ON u.id=mp.owner_user_id
        WHERE mp.id=? AND mp.ownership_issue IS NULL AND u.deleted_at IS NULL''',(profile_id,)).fetchone())


def model_profile_snapshot_valid(db, profile):
    row=db.execute('''SELECT mp.*,u.deleted_at AS owner_deleted_at FROM model_profiles mp
        LEFT JOIN users u ON u.id=mp.owner_user_id WHERE mp.id=?''',(profile['id'],)).fetchone()
    if not row:
        return False
    current=dict(row)
    if profile.get('_persona_snapshot_id') is not None:
        snapshot=db.execute('''SELECT config_hash,config_json,model_json FROM match_seat_persona_snapshots
            WHERE id=? AND room_id=? AND match_number=?''',
            (profile['_persona_snapshot_id'],profile.get('_persona_snapshot_room_id'),
             profile.get('_persona_snapshot_match_number'))).fetchone()
        actual_snapshot_hash=(hashlib.sha256((snapshot['config_json']+"\0"+(snapshot['model_json'] or "")).encode('utf-8')).hexdigest()
                              if snapshot else None)
        frozen=bool(snapshot and snapshot['config_hash']==profile.get('_persona_snapshot_config_hash')
                    and snapshot['config_hash']==actual_snapshot_hash
                    and snapshot['model_json'] is not None
                    and hashlib.sha256(snapshot['model_json'].encode('utf-8')).hexdigest()==profile.get('_frozen_model_hash')
                    and is_match_persona_frozen(db,profile.get('_persona_snapshot_room_id'),
                                                profile.get('_persona_snapshot_match_number')))
        # Profile edits and API-key rotation do not rewrite a match; deletion,
        # owner revocation, credential damage, or preparation reset invalidate it.
        return (frozen and current.get('owner_user_id')==profile.get('owner_user_id') and
                not current.get('ownership_issue') and model_profile_credential_status(current)=='ok')
    if model_profile_credential_status(current)!='ok':
        return False
    fields=('owner_user_id','base_url','model','api_key_encrypted','temperature','max_tokens','timeout_seconds','updated_at')
    return all(current.get(field)==profile.get(field) for field in fields)


def model_profile_snapshot_hash(profile):
    if profile.get('_persona_snapshot_id') is not None:
        return profile['_frozen_model_hash']
    fields=('id','owner_user_id','base_url','model','api_key_encrypted','temperature',
            'max_tokens','timeout_seconds','updated_at')
    payload=[profile.get(field) for field in fields]
    return hashlib.sha256(json.dumps(payload,ensure_ascii=False,separators=(',',':')).encode('utf-8')).hexdigest()


def model_actor_session_valid(db, user_id, session_hash):
    return bool(db.execute('''SELECT 1 FROM sessions s JOIN users u ON u.id=s.user_id
        WHERE s.token_hash=? AND s.user_id=? AND s.expires_at>? AND u.deleted_at IS NULL''',
        (session_hash,user_id,utcnow())).fetchone())


def require_chat_access(db, room_id, user):
    room=db.execute('SELECT * FROM rooms WHERE id=?',(room_id,)).fetchone()
    if not room:
        raise HTTPException(404,'房间不存在。')
    if is_judge(db,room_id,user) and not user['is_admin']:
        raise HTTPException(403,'真人裁判不能查看或发送房间公共聊天。')
    member=db.execute('''SELECT 1 FROM members WHERE room_id=? AND user_id=? AND removed_at IS NULL''',
                      (room_id,user['id'])).fetchone()
    if not (member or can_manage_room(room,user)):
        raise HTTPException(403,'你不属于这个房间，无法查看公共聊天。')
    return room


def clear_room_chat(db, room_id, match_number=None):
    if match_number is None:
        db.execute('DELETE FROM chat_messages WHERE room_id=?',(room_id,))
    else:
        db.execute('DELETE FROM chat_messages WHERE room_id=? AND match_number=?',(room_id,match_number))


def auth(db, token):
    if not token:
        raise HTTPException(401, '请先登录。')
    row = db.execute('''SELECT u.id,u.username,u.display_name,u.is_admin,s.csrf FROM sessions s
        JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? AND u.deleted_at IS NULL''',
                     (hashlib.sha256(token.encode()).hexdigest(), utcnow())).fetchone()
    if not row:
        raise HTTPException(401, '登录已过期，请重新登录。')
    return dict(row, uid=user_uid(row['id']))


def require_admin(u):
    if not u['is_admin']:
        raise HTTPException(403, '此操作仅管理员可用。')


def check_csrf(request, u):
    if not hmac.compare_digest(request.headers.get('x-csrf-token', ''), u['csrf']):
        raise HTTPException(403, '请求校验失败，请刷新页面。')


def check_origin(headers):
    """阻止其他站点借用浏览器 Cookie 发起 POST / WebSocket 请求。"""
    origin = headers.get('origin')
    if not origin:
        return True
    try:
        parsed = urlparse(origin)
        host = headers.get('host', '')
        allowed = [v.strip() for v in os.getenv('ALLOWED_ORIGINS', '').split(',') if v.strip()]
        return parsed.scheme in ('http', 'https') and (parsed.netloc == host or origin in allowed)
    except ValueError:
        return False


def require_origin(headers):
    if not check_origin(headers):
        raise HTTPException(403, '不允许跨站请求。')


def is_judge(db, room_id, user):
    return db.execute('SELECT label FROM room_judges WHERE room_id=? AND user_id=? AND left_at IS NULL AND removed_at IS NULL',
                      (room_id, user['id'])).fetchone()


def permission(db, room_id, user):
    room = db.execute('SELECT * FROM rooms WHERE id=?', (room_id,)).fetchone()
    if not room:
        raise HTTPException(404, '房间不存在。')
    membership = db.execute('SELECT alias FROM members WHERE room_id=? AND user_id=? AND removed_at IS NULL',
                            (room_id, user['id'])).fetchone()
    if not membership and not can_manage_room(room, user) and not is_judge(db, room_id, user):
        raise HTTPException(403, '你不属于这个房间。')
    return room, (membership['alias'] if membership else None)


def can_manage_room(room, user):
    return bool(user['is_admin'] or room['owner_id'] == user['id'])


def require_room_manager(db, room_id, user):
    room, mine = permission(db, room_id, user)
    if not can_manage_room(room, user):
        raise HTTPException(403, '此操作仅房主或管理员可用。')
    return room, mine


def require_seat_removal_allowed(db, room, *, target_type=None, target_key=None, ai_seat=False):
    if (room['status']!='open' or room['verdict_locked_at'] or
            db.execute('SELECT 1 FROM judge_verdicts WHERE room_id=? LIMIT 1',(room['id'],)).fetchone() or
            db.execute('SELECT 1 FROM ai_judge_verdicts WHERE room_id=? LIMIT 1',(room['id'],)).fetchone()):
        raise HTTPException(409,'比赛结束或已有裁判锁定最终判断，不能移除席位。')
    workflow=db.execute("""SELECT 1 FROM round_workflows
        WHERE room_id=? AND match_number=?
          AND state IN ('queued','generating_questions','starting_round','generating_answers',
                        'waiting_input','blocked','failed') LIMIT 1""",
        (room['id'],room['match_number'])).fetchone()
    if workflow:
        raise HTTPException(409,'本场存在尚未完成的服务端工作流，请先恢复或取消工作流，再移除席位。')
    if ai_seat and not room['match_started_at'] and is_match_persona_frozen(db,room['id'],room['match_number']):
        raise HTTPException(409,'本场准备已冻结，请先取消准备并编辑，再移除 AI 席位。')
    if target_type is not None and db.execute("""SELECT 1 FROM model_operation_tasks
        WHERE room_id=? AND match_number=? AND target_type IN ('ai_player','ai_judge')
          AND state IN ('queued','requesting') LIMIT 1""",
        (room['id'],room['match_number'])).fetchone():
        raise HTTPException(409,'本场仍有 AI 模型任务正在处理，请等待任务结束后再移除席位。')


def can_view_room(db, room_id, user):
    if not user:
        return False
    if user['is_admin']:
        return True
    room = db.execute('SELECT owner_id FROM rooms WHERE id=?', (room_id,)).fetchone()
    if not room:
        return False
    if room['owner_id'] == user['id']:
        return True
    return bool(db.execute('''SELECT 1 FROM members WHERE room_id=? AND user_id=? AND removed_at IS NULL
        UNION ALL SELECT 1 FROM room_judges WHERE room_id=? AND user_id=? AND left_at IS NULL AND removed_at IS NULL LIMIT 1''',
        (room_id,user['id'],room_id,user['id'])).fetchone())


def require_judge(db, room_id, user):
    # 管理员、普通参赛者不能冒充裁判（即使拥有其他房间的裁判资格）。
    record = is_judge(db, room_id, user)
    if not record or user['is_admin']:
        raise HTTPException(403, '只有本房间的独立裁判可以执行此操作。')
    return record


def judge_records(db, room_id):
    """统一返回真人和 AI 裁判状态；绝不在此读取判决内容。"""
    people = db.execute("""SELECT j.user_id,j.label,u.username,j.created_at,
        EXISTS(SELECT 1 FROM judge_verdicts v WHERE v.room_id=j.room_id AND v.judge_user_id=j.user_id) AS locked
        FROM room_judges j JOIN users u ON u.id=j.user_id
        WHERE j.room_id=? AND j.left_at IS NULL AND j.removed_at IS NULL AND (u.deleted_at IS NULL OR EXISTS(
            SELECT 1 FROM judge_verdicts v WHERE v.room_id=j.room_id AND v.judge_user_id=j.user_id))""", (room_id,)).fetchall()
    ai = db.execute("""SELECT j.id,j.label,j.created_at,j.model_profile_id,
        j.persona_preset_id,j.persona_preset_version,j.persona_custom_prompt,
        j.persona_output_length,j.persona_history_rounds,j.persona_revision,
        EXISTS(SELECT 1 FROM ai_judge_verdicts v WHERE v.room_id=j.room_id AND v.ai_judge_id=j.id) AS locked
        FROM ai_judges j WHERE j.room_id=? AND j.removed_at IS NULL""", (room_id,)).fetchall()
    data = [dict(r, id=r['user_id'], kind='human') for r in people]
    data += [dict(r, kind='ai', username=None, user_id=None) for r in ai]
    return sorted(data, key=lambda r: (r['created_at'], r['kind'], r['id']))


def check_no_other_active_judge_room(db, user_id, room_id, viewer=None):
    conflict = db.execute('''SELECT r.id,r.title FROM room_judges j
        JOIN rooms r ON r.id=j.room_id
        JOIN users u ON u.id=j.user_id
        WHERE j.user_id=? AND j.room_id<>? AND j.left_at IS NULL AND j.removed_at IS NULL AND r.status='open'
          AND u.deleted_at IS NULL
        ORDER BY r.id LIMIT 1''', (user_id, room_id)).fetchone()
    if conflict:
        if can_view_room(db, conflict['id'], viewer):
            detail = f'你已在未完赛房间「{conflict["title"]}」（ROOM {conflict["id"]}）担任真人裁判，请先完成当前房间的比赛。'
        else:
            detail = '该裁判正在其他未完赛房间任职，请先完成当前房间的比赛。'
        raise HTTPException(409, detail)


def check_restart_judge_conflicts(db, room_id, viewer=None):
    conflicts = db.execute('''SELECT DISTINCT u.id,u.display_name,r.id AS other_room_id,r.title
        FROM room_judges target_judge
        JOIN users u ON u.id=target_judge.user_id AND u.deleted_at IS NULL
        JOIN room_judges other ON other.user_id=target_judge.user_id AND other.room_id<>target_judge.room_id
        JOIN rooms r ON r.id=other.room_id
        WHERE target_judge.room_id=? AND target_judge.left_at IS NULL AND target_judge.removed_at IS NULL
          AND other.left_at IS NULL AND other.removed_at IS NULL AND r.status='open'
        ORDER BY u.id,r.id''', (room_id,)).fetchall()
    if conflicts:
        details = []
        for row in conflicts:
            if can_view_room(db, row['other_room_id'], viewer):
                details.append(
                    f'{row["display_name"]}（{user_uid(row["id"])}）仍在未完赛房间「{row["title"]}」（ROOM {row["other_room_id"]}）'
                )
            else:
                details.append('有保留裁判仍在其他未完赛房间任职')
        details = '；'.join(dict.fromkeys(details))
        raise HTTPException(409, f'无法重新开赛：{details}。请先完成其他房间的比赛。')


def check_judge_registration(db, room, user_id, viewer=None):
    if is_match_persona_frozen(db,room['id'],room['match_number']):
        raise HTTPException(409,'本场 AI 席位配置已冻结；如首轮尚未开始，请先取消准备并重置配置。')
    if room['owner_id'] == user_id:
        raise HTTPException(409, '房主不能同时担任本房间的独立裁判。')
    if room['status'] != 'open' or room['verdict_locked_at'] or db.execute(
        'SELECT 1 FROM judge_verdicts WHERE room_id=? LIMIT 1',(room['id'],)).fetchone() or db.execute(
        'SELECT 1 FROM ai_judge_verdicts WHERE room_id=? LIMIT 1',(room['id'],)).fetchone():
        raise HTTPException(409, '比赛已结束或有人锁定结论，不能再添加裁判。')
    if user_id > 0:
        account = db.execute('SELECT is_admin FROM users WHERE id=? AND deleted_at IS NULL',
                             (user_id,)).fetchone()
        if not account:
            raise HTTPException(404, '用户不存在或账号已删除。')
        if account['is_admin']:
            raise HTTPException(403, '管理员账号不能作为独立真人裁判加入。')
        prior=db.execute('SELECT left_at,removed_at FROM room_judges WHERE room_id=? AND user_id=?',
                         (room['id'],user_id)).fetchone()
        if prior and prior['removed_at'] is not None:
            raise HTTPException(409,'该用户已被房主移出本场比赛，不能重新加入。')
        if prior and prior['left_at'] is not None and room['match_started_at']:
            raise HTTPException(409,'该裁判已退出本场比赛，下一场可以重新加入。')
        check_no_other_active_judge_room(db, user_id, room['id'], viewer)
    if db.execute('SELECT 1 FROM members WHERE room_id=? AND user_id=?',(room['id'],user_id)).fetchone():
        raise HTTPException(409, '本房间的参赛者不能同时担任裁判。')
    if len(judge_records(db,room['id'])) >= MAX_JUDGES:
        raise HTTPException(409,f'每个房间最多 {MAX_JUDGES} 位裁判。')


def aliases(db, room_id):
    room_status=db.execute('SELECT status FROM rooms WHERE id=?',(room_id,)).fetchone()
    # A deleted account leaves an active match immediately, but its alias and
    # historical answers remain visible in the finished match until restart.
    include_deleted=bool(room_status and room_status['status']=='finished')
    humans = db.execute('''SELECT m.alias,m.user_id,u.display_name,u.username FROM members m
        JOIN users u ON u.id=m.user_id WHERE m.room_id=? AND m.removed_at IS NULL
        AND (u.deleted_at IS NULL OR ?) ORDER BY m.alias''',
        (room_id,1 if include_deleted else 0)).fetchall()
    ais = db.execute('''SELECT alias,name,model_profile_id,persona_preset_id,persona_preset_version,
        persona_custom_prompt,persona_output_length,persona_history_rounds,persona_revision
        FROM ai_players WHERE room_id=? AND removed_at IS NULL ORDER BY alias''', (room_id,)).fetchall()
    all_aliases = sorted([r['alias'] for r in humans] + [r['alias'] for r in ais])
    return humans, ais, all_aliases


def new_alias(db, room_id):
    _, _, taken = aliases(db, room_id)
    reserved = {x['alias'] for x in db.execute('SELECT alias FROM members WHERE room_id=?',(room_id,))}
    reserved.update(x['alias'] for x in db.execute('SELECT alias FROM ai_players WHERE room_id=?',(room_id,)))
    if len(taken) >= MAX_PLAYERS:
        raise HTTPException(409, f'最多支持 {MAX_PLAYERS} 位参赛者。')
    index = 0
    while True:
        alias = chr(ord('A') + index) if index < 26 else f'P{index + 1}'
        if alias not in reserved:
            return alias
        index += 1


def needs_roster_recovery(db, room):
    return room['status'] == 'open' and current_round(db, room)['status'] == 'draft' and (
        len(aliases(db, room['id'])[2]) < 2) and bool(db.execute('''SELECT 1 FROM members m
        JOIN users u ON u.id=m.user_id WHERE m.room_id=? AND u.deleted_at IS NOT NULL LIMIT 1''',
        (room['id'],)).fetchone())


def require_persona_editable(db, room):
    if room['status']!='open' or room['verdict_locked_at']:
        raise HTTPException(409,'比赛已结束或裁判判断已锁定，不能修改 AI 席位人设。')
    if room['match_started_at']:
        raise HTTPException(409,'首轮已经开始；本场人设、上下文策略和模型绑定均已冻结。')
    if is_match_persona_frozen(db,room['id'],room['match_number']):
        raise HTTPException(409,'本场准备已冻结；请先执行“取消准备并编辑”，再修改席位配置。')


def ensure_roster_unlocked(db, room, *, allow_frozen=False, allow_poststart_recovery=False):
    if room['status'] != 'open':
        raise HTTPException(409, '比赛已结束。')
    recovery=needs_roster_recovery(db,room)
    if room['match_started_at'] and not (allow_poststart_recovery and recovery):
        raise HTTPException(409,'比赛已经开始，不能再加入新的参赛者。')
    if is_match_persona_frozen(db,room['id'],room['match_number']) and not recovery and not allow_frozen:
        raise HTTPException(409,'本场 AI 席位配置已冻结；如首轮尚未开始，请先取消准备并重置配置。')
    if recovery:
        return
    r = db.execute('SELECT question FROM rounds WHERE room_id=? AND number=1', (room['id'],)).fetchone()
    if (r and r['question']) or db.execute(
        'SELECT 1 FROM judge_questions WHERE room_id=? AND round_number=1 LIMIT 1',(room['id'],)).fetchone():
        raise HTTPException(409, '首轮裁判问题已提交，无法再修改参赛名单。')


def validate_discovery_room(db, room, *, require_unfrozen=True):
    """Require an open room whose first round has no submitted questions."""
    if room['status'] != 'open' or room['match_started_at']:
        raise HTTPException(409, '比赛已经开始或房间已关闭，不能通过发现入口加入。')
    if room['verdict_locked_at'] or db.execute(
        'SELECT 1 FROM judge_verdicts WHERE room_id=? LIMIT 1', (room['id'],)
    ).fetchone() or db.execute(
        'SELECT 1 FROM ai_judge_verdicts WHERE room_id=? LIMIT 1', (room['id'],)
    ).fetchone():
        raise HTTPException(409, '裁判结论已锁定，不能再通过发现入口加入。')
    first = db.execute(
        'SELECT * FROM rounds WHERE room_id=? AND number=1', (room['id'],)
    ).fetchone()
    if not first or first['status'] != 'draft' or first['question']:
        raise HTTPException(409, '首轮问题已发布，不能再通过发现入口加入。')
    if db.execute(
        'SELECT 1 FROM judge_questions WHERE room_id=? AND round_number=1 LIMIT 1', (room['id'],)
    ).fetchone() or db.execute(
        'SELECT 1 FROM ai_judge_questions WHERE room_id=? AND round_number=1 LIMIT 1', (room['id'],)
    ).fetchone():
        raise HTTPException(409, '首轮裁判问题已提交，不能再通过发现入口加入。')
    if require_unfrozen and is_match_persona_frozen(db, room['id'], room['match_number']):
        raise HTTPException(409, '本场名单及 AI 席位配置已冻结，不能再通过发现入口加入。')
    return first


def validate_discovery_join(db, room, user, role):
    # Existing same-role seats remain idempotent even after preparation freezes the roster.
    validate_discovery_room(db, room, require_unfrozen=False)
    if role == 'player':
        if is_judge(db, room['id'], user):
            raise HTTPException(409, '本房间裁判不能作为参赛者加入。')
        active = db.execute(
            'SELECT alias FROM members WHERE room_id=? AND user_id=? AND removed_at IS NULL',
            (room['id'], user['id']),
        ).fetchone()
        if active:
            return
        prior = db.execute(
            'SELECT alias,leave_reason FROM members WHERE room_id=? AND user_id=? AND removed_at IS NOT NULL',
            (room['id'], user['id']),
        ).fetchone()
        if prior and prior['leave_reason'] != 'voluntary':
            raise HTTPException(403, '你已被移出本场比赛，不能重新加入。')
        # ensure_roster_unlocked has a deleted-account recovery exception. Discovery
        # joins must still reject every new seat while this match is persona-frozen.
        if is_match_persona_frozen(db, room['id'], room['match_number']):
            raise HTTPException(409, '本场名单及 AI 席位配置已冻结，不能通过邀请或公开大厅新增参赛者。')
        ensure_roster_unlocked(db, room, allow_frozen=False)
        if prior and active_participant_count(db, room['id']) >= MAX_PLAYERS:
            raise HTTPException(409, f'最多支持 {MAX_PLAYERS} 位参赛者。')
        if not prior and active_participant_count(db, room['id']) >= MAX_PLAYERS:
            raise HTTPException(409, f'最多支持 {MAX_PLAYERS} 位参赛者。')
        return
    if role != 'judge':
        raise HTTPException(422, '加入身份无效。')
    if user['is_admin']:
        raise HTTPException(403, '管理员账号不能作为独立真人裁判加入。')
    if is_judge(db, room['id'], user):
        return
    # Discovery entry points must not disclose the name or ID of another room.
    check_judge_registration(db, room, user['id'], viewer=None)


def join_room_seat(db, room, user, role, *, allow_frozen=True, source='invite_code'):
    """Shared transactional join path for invite-code, friend-invite and public discovery joins."""
    room_id = int(room['id'])
    if room['status'] == 'closed':
        raise HTTPException(409, '房间已关闭，不能加入。')
    left_judge = db.execute(
        'SELECT left_at,removed_at FROM room_judges WHERE room_id=? AND user_id=?',
        (room_id, user['id']),
    ).fetchone()
    if left_judge and left_judge['removed_at'] is not None:
        raise HTTPException(403, '你已被房主移出本场比赛，不能重新加入。')
    if left_judge and left_judge['left_at'] is not None and room['match_started_at']:
        raise HTTPException(403, '你已退出本场比赛，下一场可以重新加入。')
    if role == 'judge':
        if user['is_admin']:
            raise HTTPException(403, '管理员账号不能作为独立真人裁判加入。')
        existing = is_judge(db, room_id, user)
        if existing:
            return {'room_id': room_id, 'role': 'judge', 'label': existing['label'], 'already_joined': True}
        check_judge_registration(db, room, user['id'], viewer=user)
        label = norm_text(user['display_name'], 40)
        db.execute(
            '''INSERT INTO room_judges(room_id,user_id,label,created_at) VALUES(?,?,?,?)
               ON CONFLICT(room_id,user_id) DO UPDATE SET left_at=NULL,label=excluded.label''',
            (room_id, user['id'], label, utcnow()),
        )
        log_event(db, room_id, room['current_round'], 'judge_joined', '裁判',
                  '真人裁判通过' + ('好友邀请' if source == 'friend_invite' else '公开大厅' if source == 'public' else '邀请码') + '加入')
        return {'room_id': room_id, 'role': 'judge', 'label': label, 'already_joined': False}
    if role != 'player':
        raise HTTPException(422, '加入身份无效。')
    if is_judge(db, room_id, user):
        raise HTTPException(409, '本房间裁判不能作为参赛者加入。')
    old = db.execute(
        'SELECT alias FROM members WHERE room_id=? AND user_id=? AND removed_at IS NULL',
        (room_id, user['id']),
    ).fetchone()
    if old:
        return {'room_id': room_id, 'role': 'player', 'alias': old['alias'], 'already_joined': True}
    prior = db.execute(
        'SELECT alias,leave_reason FROM members WHERE room_id=? AND user_id=? AND removed_at IS NOT NULL',
        (room_id, user['id']),
    ).fetchone()
    if prior and (prior['leave_reason'] != 'voluntary' or room['match_started_at']):
        raise HTTPException(403, '你已离开本场比赛，下一场可以重新加入；被移除者不能重入本场。')
    ensure_roster_unlocked(db, room, allow_frozen=allow_frozen)
    if prior:
        if active_participant_count(db, room_id) >= MAX_PLAYERS:
            raise HTTPException(409, f'最多支持 {MAX_PLAYERS} 位参赛者。')
        alias = prior['alias']
        db.execute(
            'UPDATE members SET removed_at=NULL,leave_reason=NULL,joined_at=? WHERE room_id=? AND user_id=?',
            (utcnow(), room_id, user['id']),
        )
    else:
        alias = new_alias(db, room_id)
        db.execute(
            'INSERT INTO members(room_id,user_id,alias,joined_at) VALUES(?,?,?,?)',
            (room_id, user['id'], alias, utcnow()),
        )
    source_label = '好友邀请' if source == 'friend_invite' else '公开大厅' if source == 'public' else '邀请码'
    log_event(db, room_id, 1, 'joined', alias, '通过' + source_label + '加入比赛')
    return {'room_id': room_id, 'role': 'player', 'alias': alias, 'already_joined': False}


def current_round(db, room, number=None):
    num = number or room['current_round']
    rnd = db.execute('SELECT * FROM rounds WHERE room_id=? AND number=?', (room['id'], num)).fetchone()
    if not rnd:
        raise HTTPException(404, '轮次不存在。')
    return rnd


def clear_match_records(db, room_id):
    # 只清除比赛内容，房间、成员、AI 参赛位及裁判配置保留。
    for table in ('model_operation_tasks', 'rounds', 'suggestions', 'events', 'judge_questions', 'judge_verdicts',
                  'ai_judge_questions', 'ai_judge_verdicts', 'ai_answer_revisions', 'packets',
                  'round_workflows', 'match_seat_persona_snapshots', 'match_persona_freezes', 'chat_messages'):
        db.execute(f'DELETE FROM {table} WHERE room_id=?', (room_id,))
    db.execute('''UPDATE rooms SET verdict_json=NULL,verdict_locked_at=NULL,
        revealed_at=NULL,records_deleted=1 WHERE id=?''', (room_id,))


def check_match_number(room, number):
    if str(room['match_number']) != str(number):
        raise HTTPException(409, '房间已开始另一场比赛，请刷新后重试。')


def check_round_number(room, number):
    if str(room['current_round']) != str(number):
        raise HTTPException(409, '房间当前轮次已变化，请刷新后重试。')


def name_change_status(db, user_id):
    """Lock names for every retained account role in an opened, unfinished match."""
    active = db.execute('''SELECT r.id FROM rooms r
        WHERE r.status='open' AND r.match_started_at IS NOT NULL AND (
            r.owner_id=? OR
            EXISTS(SELECT 1 FROM room_judges j WHERE j.room_id=r.id AND j.user_id=? AND j.left_at IS NULL AND j.removed_at IS NULL) OR
            EXISTS(SELECT 1 FROM members m WHERE m.room_id=r.id AND m.user_id=? AND m.removed_at IS NULL)
        ) LIMIT 1''', (user_id, user_id, user_id)).fetchone()
    locked = bool(active)
    return {
        'name_change_locked': locked,
        'name_change_reason': '比赛进行中，暂不能修改名字。' if locked else None,
    }


def room_lock_user_ids(db, room_id):
    rows = db.execute('''SELECT owner_id AS user_id FROM rooms WHERE id=?
        UNION SELECT user_id FROM members WHERE room_id=?
        UNION SELECT user_id FROM room_judges WHERE room_id=? AND left_at IS NULL AND removed_at IS NULL''',
        (room_id, room_id, room_id)).fetchall()
    return [int(row['user_id']) for row in rows if row['user_id'] is not None]


def active_participant_count(db, room_id):
    humans=db.execute('''SELECT COUNT(*) FROM members m JOIN users u ON u.id=m.user_id
        WHERE m.room_id=? AND m.removed_at IS NULL AND u.deleted_at IS NULL''',(room_id,)).fetchone()[0]
    ais=db.execute('SELECT COUNT(*) FROM ai_players WHERE room_id=? AND removed_at IS NULL',(room_id,)).fetchone()[0]
    return int(humans)+int(ais)


def workflow_roster_revision(db, room_id):
    """Fingerprint the actual contestant and judge seats, excluding transient viewers."""
    humans=[tuple(row) for row in db.execute('''SELECT 'human' AS kind,m.alias,m.user_id
        FROM members m JOIN users u ON u.id=m.user_id
        WHERE m.room_id=? AND m.removed_at IS NULL AND u.deleted_at IS NULL
        ORDER BY m.alias,m.user_id''',(room_id,)).fetchall()]
    ais=[tuple(row) for row in db.execute('''SELECT 'ai' AS kind,alias,name,model_profile_id,
        persona_preset_id,persona_preset_version,persona_custom_prompt,persona_output_length,
        persona_history_rounds,persona_revision FROM ai_players WHERE room_id=? AND removed_at IS NULL ORDER BY alias''',(room_id,)).fetchall()]
    human_judges=[tuple(row) for row in db.execute('''SELECT 'human' AS kind,j.user_id,j.label
        FROM room_judges j JOIN users u ON u.id=j.user_id
        WHERE j.room_id=? AND j.left_at IS NULL AND j.removed_at IS NULL AND u.deleted_at IS NULL
        ORDER BY j.user_id''',(room_id,)).fetchall()]
    ai_judges=[tuple(row) for row in db.execute('''SELECT 'ai' AS kind,id,label,model_profile_id,
        persona_preset_id,persona_preset_version,persona_custom_prompt,persona_output_length,
        persona_history_rounds,persona_revision FROM ai_judges WHERE room_id=? AND removed_at IS NULL ORDER BY id''',(room_id,)).fetchall()]
    payload={'participants':humans+ais,'judges':human_judges+ai_judges}
    return hashlib.sha256(json.dumps(payload,ensure_ascii=False,separators=(',',':')).encode('utf-8')).hexdigest()


def participant_roster_revision(db, room_id):
    """Fingerprint contestant identities, excluding per-seat model bindings.

    Independent batch calls revalidate each target seat's binding separately:
    changing one queued seat must not invalidate requests already running for
    other seats. Durable workflows still use workflow_roster_revision().
    """
    humans=[tuple(row) for row in db.execute('''SELECT 'human' AS kind,m.alias,m.user_id
        FROM members m JOIN users u ON u.id=m.user_id
        WHERE m.room_id=? AND m.removed_at IS NULL AND u.deleted_at IS NULL
        ORDER BY m.alias,m.user_id''',(room_id,)).fetchall()]
    ais=[tuple(row) for row in db.execute('''SELECT 'ai' AS kind,alias,name,persona_preset_id,
        persona_custom_prompt,persona_output_length,persona_history_rounds,persona_revision
        FROM ai_players WHERE room_id=? AND removed_at IS NULL ORDER BY alias''',(room_id,)).fetchall()]
    payload=humans+ais
    return hashlib.sha256(json.dumps(payload,ensure_ascii=False,separators=(',',':')).encode('utf-8')).hexdigest()


def round_question_rows(db, room_id, round_number):
    rows=db.execute('''SELECT q.text,q.created_at,j.label,'human' AS kind,q.id
        FROM judge_questions q JOIN room_judges j
        ON j.room_id=q.room_id AND j.user_id=q.judge_user_id
        WHERE q.room_id=? AND q.round_number=?
        UNION ALL
        SELECT q.text,q.created_at,j.label,'ai' AS kind,q.id
        FROM ai_judge_questions q JOIN ai_judges j ON j.id=q.ai_judge_id
        WHERE q.room_id=? AND q.round_number=?
        ORDER BY 2,4,5''',(room_id,round_number,room_id,round_number)).fetchall()
    if rows:
        return rows
    legacy=db.execute('SELECT question,created_at FROM rounds WHERE room_id=? AND number=?',
                      (room_id,round_number)).fetchone()
    if legacy and legacy['question']:
        return [{'text':legacy['question'],'created_at':legacy['created_at'],
                 'label':'管理员','kind':'legacy','id':0}]
    return []


def combined_round_question(rows):
    return '\n\n'.join(f'【裁判问题 {i}】\n{row["text"]}' for i,row in enumerate(rows,1))


def combined_question_length_with_addition(db, room_id, round_number, text):
    rows=list(round_question_rows(db,room_id,round_number))
    rows.append({'text':text})
    return len(combined_round_question(rows))


def round_deadline_expired(round_row, now=None):
    deadline=round_row['deadline_at'] if 'deadline_at' in round_row.keys() else None
    if not deadline:
        return False
    current=now or datetime.now(timezone.utc)
    if isinstance(current,str):
        current=datetime.fromisoformat(current)
    return current >= datetime.fromisoformat(deadline)


def timed_out_aliases(db, round_id):
    return [row['alias'] for row in db.execute(
        'SELECT alias FROM round_timeouts WHERE round_id=? ORDER BY alias',(round_id,)).fetchall()]


def ensure_persona_participant_roster_unchanged(db,room):
    # The first-round preparation snapshot must not be reused after the actual
    # contestant roster changes. Later voluntary departures follow match rules.
    if room['match_started_at']:
        return
    frozen=db.execute('''SELECT participant_roster_revision FROM match_persona_freezes
        WHERE room_id=? AND match_number=?''',(room['id'],room['match_number'])).fetchone()
    expected=frozen['participant_roster_revision'] if frozen else None
    # A pre-upgrade freeze may have no roster fingerprint. Fail closed rather
    # than silently trusting a snapshot whose original roster cannot be verified.
    if frozen and (not expected or expected!=participant_roster_revision(db,room['id'])):
        raise HTTPException(409,'首轮准备期间参赛名单或匿名代号已变化，或旧快照缺少名单校验；请取消准备并重新入队。')


def cancel_room_invites(db, room_id, now=None):
    now = now or utcnow()
    rows = db.execute(
        "SELECT id,inviter_user_id,invitee_user_id FROM room_invites WHERE room_id=? AND status='pending'",
        (room_id,),
    ).fetchall()
    db.execute(
        """UPDATE room_invites SET status='cancelled',responded_at=?,updated_at=?
           WHERE room_id=? AND status='pending'""",
        (now, now, room_id),
    )
    notifications = {}
    for row in rows:
        invite_id = int(row['id'])
        for user_id in (int(row['inviter_user_id']), int(row['invitee_user_id'])):
            notifications.setdefault(user_id, []).append(invite_id)
    return notifications


async def notify_room_invite_updates(hub, notifications):
    for user_id, invite_ids in (notifications or {}).items():
        for invite_id in invite_ids:
            await hub.notify_account(
                user_id, {'type':'room_invite_updated','invite_id':invite_id}
            )


def start_round_record(db, room, rnd, question):
    ensure_persona_participant_roster_unchanged(db,room)
    freeze_match_personas(db,room,source='round_start',
        participant_roster_revision=participant_roster_revision(db,room['id']))
    started=datetime.now(timezone.utc)
    duration=room['round_duration_seconds'] if 'round_duration_seconds' in room.keys() else None
    deadline=(started+timedelta(seconds=int(duration))).isoformat(timespec='milliseconds') if duration else None
    started_at=started.isoformat(timespec='milliseconds')
    db.execute('''UPDATE rounds SET question=?,status='collecting',started_at=?,
        duration_seconds=?,deadline_at=?,timeout_ended_at=NULL WHERE id=? AND status='draft' ''',
        (question,started_at,duration,deadline,rnd['id']))
    if db.execute('SELECT changes()').fetchone()[0]!=1:
        raise HTTPException(409,'本轮状态已变化，请刷新后重试。')
    db.execute('UPDATE rooms SET match_started_at=COALESCE(match_started_at,?) WHERE id=?',
               (started_at,room['id']))
    invite_notifications = cancel_room_invites(db, room['id'], started_at)
    return {'started_at':started_at,'duration_seconds':duration,'deadline_at':deadline,
            'cancelled_invite_notifications': invite_notifications}


def inspect_round_start(db, room):
    rnd=current_round(db,room)
    participant_count=active_participant_count(db,room['id'])
    rows=round_question_rows(db,room['id'],rnd['number'])
    question=combined_round_question(rows)
    reason=None
    if room['status']!='open' or room['verdict_locked_at']:
        reason='比赛已结束或裁判判断已锁定。'
    elif rnd['status']!='draft':
        reason='本轮已经开始。'
    elif participant_count<2:
        reason='至少需要两名在场参赛者，才能开始统一作答。'
    elif not rows:
        reason='还没有裁判提交问题。'
    elif len(question)>6000:
        reason='裁判问题合计超过 6000 字，请减少内容后重新开局。'
    return {'round':rnd,'participant_count':participant_count,'questions':rows,
            'question':question,'reason':reason,'question_chars':len(question)}


def model_request_count(db, room_id, match_number):
    return int(db.execute('''SELECT COUNT(*) FROM model_operation_tasks
        WHERE room_id=? AND match_number=? AND request_started_at IS NOT NULL''',
        (room_id,match_number)).fetchone()[0])


def match_readiness(db, room):
    rnd=current_round(db,room)
    validation=inspect_round_start(db,room)
    judges=judge_records(db,room['id'])
    question_count=len(validation['questions'])
    human_pending=0
    for judge in judges:
        if judge['kind']=='human' and not db.execute('''SELECT 1 FROM judge_questions
            WHERE room_id=? AND round_number=? AND judge_user_id=?''',
            (room['id'],rnd['number'],judge['user_id'])).fetchone():
            human_pending+=1
    ai_rows=db.execute('''SELECT j.id,j.model_profile_id,q.id AS question_id,
            mp.*,u.deleted_at AS owner_deleted_at
        FROM ai_judges j
        LEFT JOIN model_profiles mp ON mp.id=j.model_profile_id
        LEFT JOIN users u ON u.id=mp.owner_user_id
        LEFT JOIN ai_judge_questions q ON q.room_id=j.room_id AND q.round_number=? AND q.ai_judge_id=j.id
        WHERE j.room_id=? AND j.removed_at IS NULL ORDER BY j.id''',(rnd['number'],room['id'])).fetchall()
    auto_pending=0
    unbound_ai_pending=0
    unavailable_ai_pending=0
    for row in ai_rows:
        if row['question_id'] is not None:
            continue
        if row['model_profile_id'] is None:
            unbound_ai_pending+=1
            continue
        if model_profile_credential_status(dict(row))=='ok':
            auto_pending+=1
        else:
            unavailable_ai_pending+=1
    manual_pending=human_pending+unbound_ai_pending
    attempts=model_request_count(db,room['id'],room['match_number'])
    limit=room['model_request_limit']
    limit_reached=limit is not None and attempts>=limit
    can_generate=(room['status']=='open' and rnd['status']=='draft' and
                  validation['participant_count']>=2 and auto_pending>0 and
                  not limit_reached and validation['question_chars']<=6000)
    blockers=[]
    if validation['participant_count']<2:
        blockers.append(f'当前仅有 {validation["participant_count"]} 位参赛者；至少需要两名在场参赛者才能开始统一作答。')
    if room['status']!='open':
        blockers.append('本场比赛已结束。')
    elif rnd['status']!='draft':
        blockers.append('当前轮次已开始作答。')
    elif not question_count and not auto_pending:
        blockers.append('本轮尚无裁判问题。')
    if validation['question_chars']>6000:
        blockers.append('裁判问题合计超过 6000 字。')
    notices=[]
    if manual_pending:
        notices.append(f'{manual_pending} 位真人 / 手动 AI 裁判尚未交题；已有至少一份合规问题时，房主仍可按现有规则确认开局。')
    if unavailable_ai_pending:
        notices.append(f'{unavailable_ai_pending} 位 AI 裁判配置不可用，请在 AI 裁判管理检查席位，并修复个人配置或更换绑定。')
    if limit_reached:
        notices.append('本场模型请求次数已达上限；可调整上限或手动转录。')
    elif auto_pending:
        notices.append(f'{auto_pending} 位可用模型 AI 裁判尚未交题。')
    if not judges:
        notices.append('当前使用外部裁判流程，不需要配置模型 API；可手动录入并发布问题。')
    return {
        'participant_count':validation['participant_count'],
        'question_count':question_count,
        'question_chars':validation['question_chars'],
        'total_judges':len(judges),
        'submitted_judges':sum(1 for j in judges if
            (j['kind']=='human' and db.execute('''SELECT 1 FROM judge_questions
                WHERE room_id=? AND round_number=? AND judge_user_id=?''',
                (room['id'],rnd['number'],j['user_id'])).fetchone()) or
            (j['kind']=='ai' and db.execute('''SELECT 1 FROM ai_judge_questions
                WHERE room_id=? AND round_number=? AND ai_judge_id=?''',
                (room['id'],rnd['number'],j['id'])).fetchone())),
        'auto_pending':auto_pending,'manual_pending':manual_pending,
        'unavailable_ai_pending':unavailable_ai_pending,
        'independent_judges':len(judges),'external_judge':not judges,
        'phase':rnd['status'],'can_start':validation['reason'] is None,
        'can_generate_and_start':can_generate,
        'model_request_count':attempts,'model_request_limit':limit,
        'model_request_remaining':None if limit is None else max(0,int(limit)-attempts),
        'model_limit_reached':limit_reached,'blockers':blockers,'notices':notices,
        'manual_question_required':not judges and rnd['status']=='draft' and not question_count,
        'suggested_view':('admin' if validation['participant_count']<2 else
                          'human-judges' if human_pending else
                          'ai' if unbound_ai_pending or unavailable_ai_pending or auto_pending else 'admin'),
    }


def model_operation_view(row):
    return {
        'id':row['id'],'workflow_id':row['workflow_id'] if 'workflow_id' in row.keys() else None,
        'credential_version_changed':bool(row['credential_version_changed']) if 'credential_version_changed' in row.keys() else False,
        'purpose':row['purpose'],'target_type':row['target_type'],
        'target_key':row['target_key'],'target_label':row['target_label'],
        'profile_name':row['profile_name'],'model_name':row['model_name'],
        'state':row['state'],'retry_of':row['retry_of'],
        'queued_at':row['queued_at'],'request_started_at':row['request_started_at'],
        'request_finished_at':row['request_finished_at'],'finished_at':row['finished_at'],
        'queue_ms':row['queue_ms'],'duration_ms':row['duration_ms'],
        'request_succeeded':None if row['request_succeeded'] is None else bool(row['request_succeeded']),
        'result_applied':bool(row['result_applied']),'usage_known':bool(row['usage_known']),
        'prompt_tokens':row['prompt_tokens'],'completion_tokens':row['completion_tokens'],
        'total_tokens':row['total_tokens'],'error_message':row['error_message'],
    }


def public_room(db, room, user, mine):
    is_admin = bool(user['is_admin'])
    manager = can_manage_room(room, user)
    judge = is_judge(db, room['id'], user)
    is_judge_view = bool(judge) and not is_admin
    humans, ais, roster = aliases(db, room['id'])
    judges = judge_records(db,room['id'])
    persona_revealed=bool(room['revealed_at'])
    revealed_personas=revealed_persona_rows(db,room['id'],room['match_number']) if persona_revealed else []
    persona_frozen=is_match_persona_frozen(db,room['id'],room['match_number'])
    rounds = db.execute('SELECT * FROM rounds WHERE room_id=? ORDER BY number', (room['id'],)).fetchall()
    body = []
    for r in rounds:
        got = db.execute('SELECT alias,text,submitted_at,edited_at FROM answers WHERE round_id=? ORDER BY alias', (r['id'],)).fetchall()
        answer_map = {a['alias']: {'text': a['text'], 'submitted_at': a['submitted_at'], 'edited_at':a['edited_at']}
                      for a in got if r['status'] == 'revealed' or (not is_judge_view and a['alias'] == mine)}
        qrows = db.execute('''SELECT q.id,q.text,q.created_at,q.judge_user_id,j.label,'human' AS kind,q.judge_user_id AS judge_id
            FROM judge_questions q JOIN room_judges j ON q.room_id=j.room_id AND q.judge_user_id=j.user_id
            WHERE q.room_id=? AND q.round_number=?
            UNION ALL
            SELECT q.id,q.text,q.created_at,NULL AS judge_user_id,j.label,'ai' AS kind,q.ai_judge_id AS judge_id
            FROM ai_judge_questions q JOIN ai_judges j ON q.ai_judge_id=j.id
            WHERE q.room_id=? AND q.round_number=?
            ORDER BY 3,6,1''',(room['id'],r['number'],room['id'],r['number'])).fetchall()
        body.append(dict(number=r['number'], question=r['question'], status=r['status'],
                         revealed_at=r['revealed_at'], started_at=r['started_at'],
                         duration_seconds=r['duration_seconds'],deadline_at=r['deadline_at'],
                         timeout_ended_at=r['timeout_ended_at'],
                         timed_out=timed_out_aliases(db,r['id']),
                         submitted=[a['alias'] for a in got if a['alias'] in roster or r['status']=='revealed'],
                         questions=[{'id':x['id'],'text':x['text'],'created_at':x['created_at'],
                                     'judge':x['label'],'kind':x['kind'],'judge_id':x['judge_id'],
                                     'mine':x['kind']=='human' and x['judge_user_id']==user['id']} for x in qrows],
                         answers=answer_map))
    pkts = db.execute('SELECT id,through_round,version,sha256,created_at,sent_at FROM packets WHERE room_id=? ORDER BY id DESC',
                      (room['id'],)).fetchall()
    verdict = None
    if room['revealed_at'] and room['verdict_json'] and not is_judge_view:
        verdict = json.loads(room['verdict_json'])
    verdicts = []
    if room['revealed_at'] and not is_judge_view:
        if verdict:
            verdicts.append({'judge':room['judge'],'legacy':True,**verdict})
        for row in db.execute('''SELECT j.label,v.verdict_json FROM judge_verdicts v
            JOIN room_judges j ON j.room_id=v.room_id AND j.user_id=v.judge_user_id
            WHERE v.room_id=? AND j.left_at IS NULL AND j.removed_at IS NULL ORDER BY j.created_at,j.user_id''',(room['id'],)):
            verdicts.append({'judge':row['label'],'kind':'human','legacy':False,
                             **json.loads(row['verdict_json'])})
        for row in db.execute('''SELECT j.label,v.verdict_json FROM ai_judge_verdicts v
            JOIN ai_judges j ON j.id=v.ai_judge_id
            WHERE v.room_id=? ORDER BY j.created_at,j.id''',(room['id'],)):
            verdicts.append({'judge':row['label'],'kind':'ai','legacy':False,
                             **json.loads(row['verdict_json'])})
    my_verdict = None
    if is_judge_view:
        row = db.execute('SELECT verdict_json FROM judge_verdicts WHERE room_id=? AND judge_user_id=?',
                         (room['id'],user['id'])).fetchone()
        if row:
            my_verdict = json.loads(row['verdict_json'])
    # 裁判永远只收到代号，不收到 A/B 属于人类还是 AI、任何玩家账户信息或他人裁判结论。
    if is_judge_view:
        suggestions = []
        for s in db.execute('''SELECT s.round_number,s.text,s.created_at,m.alias
            FROM suggestions s LEFT JOIN members m ON m.room_id=s.room_id AND m.user_id=s.sender_id
            WHERE s.room_id=? ORDER BY s.id''', (room['id'],)):
            suggestions.append({'round_number':s['round_number'],'text':s['text'],
                'created_at':s['created_at'],'alias':s['alias'] or '主持人'})
        return {'id':room['id'],'title':room['title'],'status':room['status'],
            'match_number':room['match_number'],'records_deleted':bool(room['records_deleted']),
            'can_manage':False,'is_owner':False,
            'current_round':room['current_round'],'verdict_locked':bool(my_verdict),
            'revealed_at':room['revealed_at'],'mine':None,'is_admin':False,'is_judge':True,
            'my_judge_label':judge['label'],'my_verdict':my_verdict,
            'aliases':roster,'rounds':body,'suggestions':suggestions,
            'judges_count':len(judges),'server_now':utcnow(),
            'personas_revealed':persona_revealed,'seat_personas':revealed_personas}
    suggestions = db.execute('''SELECT s.id,s.round_number,s.text,s.created_at,u.display_name,
        m.alias FROM suggestions s JOIN users u ON u.id=s.sender_id
        LEFT JOIN members m ON m.room_id=s.room_id AND m.user_id=s.sender_id
        WHERE s.room_id=? ORDER BY s.id''', (room['id'],)).fetchall()
    ai_edits = {}
    model_profiles = []
    profile_summaries = {}
    if manager:
        bound_ids={row['model_profile_id'] for row in db.execute(
            '''SELECT model_profile_id FROM ai_players WHERE room_id=? AND removed_at IS NULL AND model_profile_id IS NOT NULL
               UNION SELECT model_profile_id FROM ai_judges WHERE room_id=? AND removed_at IS NULL AND model_profile_id IS NOT NULL''',
            (room['id'],room['id']))}
        for profile_id in sorted(bound_ids):
            row=db.execute('''SELECT mp.*,u.deleted_at AS owner_deleted_at FROM model_profiles mp
                LEFT JOIN users u ON u.id=mp.owner_user_id WHERE mp.id=?''',(profile_id,)).fetchone()
            if not row:
                continue
            profile=dict(row)
            summary={'id':profile['id'],'name':profile['name'],'model':profile['model'],
                     'owned_by_me':profile['owner_user_id']==user['id'],
                     'credential_status':model_profile_credential_status(profile)}
            profile_summaries[profile_id]=summary
            model_profiles.append(summary)
    if manager and not room['records_deleted']:
        now_round = current_round(db,room)
        ai_edits = {row['alias']:row['text'] for row in db.execute('''SELECT a.alias,a.text FROM answers a
            JOIN ai_players ai ON ai.room_id=? AND ai.alias=a.alias
            WHERE a.round_id=? AND ai.removed_at IS NULL''',(room['id'],now_round['id']))}
    my_points_result=None
    if room['status']=='finished' and not is_judge_view:
        points_row=db.execute('''SELECT outcome,delta,points_after,streak_after,settled_at
            FROM points_ledger WHERE room_id=? AND match_number=? AND user_id=?''',
            (room['id'],room['match_number'],user['id'])).fetchone()
        if points_row:
            my_points_result=dict(points_row)
    result={'id':room['id'],'title':room['title'],'judge':room['judge'],
            'match_number':room['match_number'],'records_deleted':bool(room['records_deleted']),
            'my_points_result':my_points_result,'match_started':bool(room['match_started_at']),
            'public_listing':bool(room['public_listing']),
            'public_description':room['public_description'] or '',
            'persona_frozen':bool(persona_frozen) if manager else False,
            'can_manage':manager,'is_owner':room['owner_id']==user['id'],
            'roster_recovery':manager and needs_roster_recovery(db,room),
            'status':room['status'],'current_round':room['current_round'],
            'verdict_locked':bool(room['verdict_locked_at']) or (bool(judges) and all(j['locked'] for j in judges)),
            'revealed_at':room['revealed_at'],'personas_revealed':persona_revealed,
            'verdict':verdict,'verdicts':verdicts,
            'mine':mine,'is_admin':is_admin,'is_judge':False,
            'self_withdrawn':bool(db.execute('SELECT 1 FROM members WHERE room_id=? AND user_id=? AND removed_at IS NOT NULL',(room['id'],user['id'])).fetchone()),
            'invite_code':room['code'] if manager else None,
            'humans':[{'alias':r['alias'],'user_id':r['user_id'],'uid':user_uid(r['user_id']),
                       'name':r['display_name'], 'username':r['username']} for r in humans],
            'ais':[{'alias':r['alias'],'name':r['name'],
                    'model_profile_id':r['model_profile_id'] if manager else None,
                    'model_profile':profile_summaries.get(r['model_profile_id']) if manager else None,
                    'persona':persona_config_from_row(dict(r),'participant') if manager else None} for r in ais],
            'judges': [{'id':r['id'],'kind':r['kind'],'user_id':r['user_id'],
                        'label':r['label'],'username':r['username'],
                        'model_profile_id':r['model_profile_id'] if manager and r['kind']=='ai' else None,
                        'model_profile':profile_summaries.get(r['model_profile_id']) if manager and r['kind']=='ai' else None,
                        'persona':persona_config_from_row(dict(r),'judge') if manager and r['kind']=='ai' else None,
                        'uid':user_uid(r['user_id']) if r['kind']=='human' else None,
                        'locked':bool(r['locked'])} for r in judges] if manager else
                      [{'kind':r['kind'],'label':r['label'],'locked':bool(r['locked'])} for r in judges],
            'rounds':body,'suggestions':[dict(s) for s in suggestions],
            'ai_edits':ai_edits,'packets':[dict(p) for p in pkts],
            'model_profiles':model_profiles,'model_api_enabled':has_valid_credential_key(),
            'server_now':utcnow()}
    if persona_revealed:
        result['personas_revealed']=True
        result['seat_personas']=revealed_personas
    if manager:
        result['personas_revealed']=persona_revealed
        result['personas_frozen']=persona_frozen
        result['round_duration_seconds']=room['round_duration_seconds']
        current_round_row=db.execute('SELECT status FROM rounds WHERE room_id=? AND number=?',
                                      (room['id'],room['current_round'])).fetchone()
        has_current_round=bool(current_round_row)
        phase_purpose=None
        if current_round_row and current_round_row['status']=='draft':
            phase_purpose='judge_question'
        elif current_round_row and current_round_row['status']=='collecting':
            phase_purpose='ai_answer'
        elif current_round_row and current_round_row['status']=='revealed' and room['status']=='open':
            all_rounds=db.execute('SELECT status FROM rounds WHERE room_id=?',(room['id'],)).fetchall()
            if all_rounds and all(row['status']=='revealed' for row in all_rounds):
                phase_purpose='judge_verdict'
        all_operations=db.execute('''SELECT * FROM model_operation_tasks
            WHERE room_id=? AND match_number=? ORDER BY id DESC LIMIT 60''',
            (room['id'],room['match_number'])).fetchall()
        operations=[row for row in all_operations
                    if has_current_round and phase_purpose and
                    row['round_number']==room['current_round'] and row['purpose']==phase_purpose][:30]
        active_ids={row['id'] for row in operations}
        history=[row for row in all_operations if row['id'] not in active_ids][:30]
        result.update({
            # Clearing completed records removes the old round rows as well; do not
            # make a read-only room refresh fail while waiting for the next match.
            'readiness':match_readiness(db,room) if has_current_round else None,
            'model_operations':[model_operation_view(row) for row in operations],
            'model_operation_history':[model_operation_view(row) for row in history],
            'model_request_count':model_request_count(db,room['id'],room['match_number']),
            'model_request_limit':room['model_request_limit'],
        })
        workflow_row=db.execute('''SELECT * FROM round_workflows
            WHERE room_id=? AND match_number=? AND round_number=?
            ORDER BY id DESC LIMIT 1''',(room['id'],room['match_number'],room['current_round'])).fetchone()
        if workflow_row:
            workflow_state=workflow_row['state']
            result['round_workflow']={
                'id':workflow_row['id'],'mode':workflow_row['mode'],
                'state':workflow_state,'stage':workflow_row['stage'],
                'waiting_reason':workflow_row['waiting_reason'],
                'error_message':workflow_row['error_message'],
                'can_cancel':workflow_state in ('queued','generating_questions','starting_round',
                    'generating_answers','waiting_input','blocked','failed'),
                'can_resume':workflow_state in ('waiting_input','blocked','failed'),
                'requires_unknown_confirmation':bool(
                    workflow_row['waiting_reason'] and '结果未知' in workflow_row['waiting_reason']),
            }
        else:
            result['round_workflow']=None
    return result


def anonymous_match_packet(db, room_id, through_round=None, history_rounds=None):
    """Build a full-match judging packet containing aliases and text only."""
    _, _, roster = aliases(db, room_id)
    lines = ['多人图灵测试 · 全场匿名裁判资料',
             '只包含匿名代号、每轮裁判问题、原始回答及结构化超时状态；不包含真实身份或模型来源。']
    rounds = db.execute('''SELECT id,number,question FROM rounds WHERE room_id=?
        AND (? IS NULL OR number<=?) ORDER BY number''',
        (room_id, through_round, through_round)).fetchall()
    if history_rounds is not None:
        if history_rounds <= 0:
            rounds=[]
        else:
            rounds=rounds[-int(history_rounds):]
    for rnd in rounds:
        lines += ['', f'===== 第 {rnd["number"]} 轮 =====', '', '【裁判问题】', rnd['question']]
        answers = {row['alias']: row['text'] for row in db.execute(
            'SELECT alias,text FROM answers WHERE round_id=?',(rnd['id'],))}
        timed_out=set(timed_out_aliases(db,rnd['id']))
        for alias in sorted(set(roster)|set(answers)|timed_out):
            content=answers.get(alias)
            if content is None:
                content='（超时未提交）' if alias in timed_out else '（本轮没有有效回答）'
            lines += ['', f'【参与者 {alias}】', content]
    lines += ['', '—— 全场匿名资料结束 ——']
    return '\n'.join(lines) + '\n'


def anonymous_player_history(db, room_id, alias, through_round, history_rounds=None):
    """Return only this AI seat's own prior answers, never other contestants' text."""
    lines = []
    rounds = db.execute('''SELECT id,number,question FROM rounds
        WHERE room_id=? AND number<=? ORDER BY number''',(room_id,through_round)).fetchall()
    if history_rounds is not None:
        if history_rounds <= 0:
            rounds=[]
        else:
            rounds=rounds[-int(history_rounds):]
    for rnd in rounds:
        answer=db.execute('SELECT text FROM answers WHERE round_id=? AND alias=?',
                          (rnd['id'],alias)).fetchone()
        if answer:
            lines += [f'第 {rnd["number"]} 轮问题：',rnd['question'],
                      f'你在第 {rnd["number"]} 轮的回答：',answer['text'],'']
        elif alias in timed_out_aliases(db,rnd['id']):
            lines += [f'第 {rnd["number"]} 轮问题：',rnd['question'],
                      f'你在第 {rnd["number"]} 轮的状态：','超时未提交','']
    return '\n'.join(lines) if lines else '（此前没有已完成轮次。）'


def is_complete(db, rnd, room_id):
    _, _, expected = aliases(db, room_id)
    collected = {r['alias'] for r in db.execute('SELECT alias FROM answers WHERE round_id=?', (rnd['id'],))}
    collected.update(timed_out_aliases(db,rnd['id']))
    original_count = db.execute('SELECT COUNT(*) FROM members WHERE room_id=?', (room_id,)).fetchone()[0]
    original_count += db.execute('SELECT COUNT(*) FROM ai_players WHERE room_id=?', (room_id,)).fetchone()[0]
    if original_count >= 2 and set(expected).issubset(collected):
        db.execute('UPDATE rounds SET status=?,revealed_at=? WHERE id=?', ('revealed', utcnow(), rnd['id']))
        return True
    return False


def log_event(db, room_id, number, kind, actor, text):
    db.execute('INSERT INTO events (room_id,round_number,kind,actor,text,created_at) VALUES(?,?,?,?,?,?)',
               (room_id,number,kind,actor,text,utcnow()))


def judge_packet(db, room, through):
    rnd = current_round(db, room, through)
    if rnd['status'] != 'revealed':
        raise HTTPException(409,'本轮尚未统一公开，不能生成快照。')
    entries=db.execute('SELECT alias,text FROM answers WHERE round_id=? ORDER BY alias',(rnd['id'],)).fetchall()
    timeouts=set(timed_out_aliases(db,rnd['id']))
    _,_,roster=aliases(db,room['id'])
    if len(set(roster)|{row['alias'] for row in entries}|timeouts)<2:
        raise HTTPException(409,'本轮有效参赛席位不足。')
    lines = ['AI 图灵测试 · 单轮匿名裁判快照', f'范围：仅第 {through} 轮',
             '请根据本轮匿名答复判断；超时未提交席位会明确标记，不作为回答正文。',
             '', '【本轮裁判问题】', rnd['question']]
    answer_map={row['alias']:row['text'] for row in entries}
    for alias in sorted(set(roster)|set(answer_map)|timeouts):
        if alias in answer_map:
            lines += ['', f'【参与者 {alias} · 原始回答】', answer_map[alias]]
        elif alias in timeouts:
            lines += ['', f'【参与者 {alias}】', '（超时未提交）']
    lines += ['', '—— 本轮资料结束 ——']
    return '\n'.join(lines) + '\n'


def round_markdown(db, room, number, user, mine):
    data = public_room(db, room, user, mine)
    r = data['rounds'][number-1]
    if data['is_judge']:
        lines = [f'# {room["title"]} · 第 {number} 轮 · 裁判匿名记录', '',
                 f'状态：{r["status"]}', '', '## 本轮问题', '',
                 r['question'] or '（等待管理员开启作答）', '', '## 匿名参赛者回答', '']
        for alias in sorted(set(data['aliases']) | set(r['answers']) | set(r['timed_out'])):
            answer = r['answers'].get(alias)
            status_text=('（超时未提交）' if alias in r['timed_out'] else
                         answer['text'] if answer else '（已提交，待统一揭晓）' if alias in r['submitted'] else '（未提交）')
            lines += [f'### 参与者 {alias}',status_text,'']
        lines += ['## 本轮匿名提问与追问', '']
        for suggestion in data['suggestions']:
            if suggestion['round_number']==number:
                lines.append(f'- {suggestion["alias"]}: {suggestion["text"]}')
        return '\n'.join(lines) + '\n'
    lines = [f'# {room["title"]} · 第 {number} 轮', '',f'状态：{r["status"]}',
             f'裁判：{room["judge"]}', '', '## 裁判问题', '', r['question'] or '（尚未发布）',
             '', '## 本轮玩家提议 / 追问', '']
    for s in data['suggestions']:
        if s['round_number'] == number:
            lines += [f'- {s["created_at"]} {s["alias"] or "管理员"}（{s["display_name"]}）：{s["text"]}']
    # Build the historical roster from this round's own records. While a round is
    # still collecting, retain active seats as well so an in-progress log can show
    # who has not submitted yet. A revealed round is represented only by answers
    # and timeout records, including seats removed after they participated.
    round_row = current_round(db, room, number)
    submitted_aliases = {row['alias'] for row in db.execute(
        'SELECT alias FROM answers WHERE round_id=?', (round_row['id'],))}
    historical_aliases = submitted_aliases | set(r['timed_out'])
    if r['status'] != 'revealed':
        historical_aliases.update(h['alias'] for h in data['humans'])
        historical_aliases.update(ai['alias'] for ai in data['ais'])
    human_seats = {row['alias']: row for row in db.execute('''SELECT m.alias,m.user_id,
        u.display_name,u.username,m.removed_at FROM members m
        JOIN users u ON m.user_id=u.id WHERE m.room_id=? ORDER BY m.alias''',(room['id'],))}
    ai_seats = {row['alias']: row for row in db.execute(
        'SELECT alias,name,removed_at FROM ai_players WHERE room_id=? ORDER BY alias',
        (room['id'],))}
    lines += ['', '## 参赛者回答', '']
    for a in sorted(historical_aliases):
        answer = r['answers'].get(a)
        if answer:
            status_text = answer['text']
        elif a in submitted_aliases:
            status_text = '（已提交，待统一揭晓）'
        elif a in r['timed_out']:
            status_text = '（超时未提交）'
        else:
            status_text = '（未提交）'
        if a in human_seats:
            h = human_seats[a]
            label = '已移出的原人类参赛者' if h['removed_at'] else '人类'
            lines += [f'### {a} · {label} · {h["display_name"]} (@{h["username"]}) · UID {user_uid(h["user_id"])}',
                      f'提交时间：{answer["submitted_at"]}' if answer else '',
                      status_text, '']
        elif a in ai_seats:
            ai = ai_seats[a]
            label = '已移出的 AI 参赛者' if ai['removed_at'] else 'AI'
            lines += [f'### {a} · {label} · {ai["name"]}', '', status_text, '']
        else:
            # Keep the answer visible even if its original seat metadata is gone.
            lines += [f'### {a} · 参赛者', status_text, '']
    lines += ['', '## 本轮事件时间线', '']
    for event in db.execute('SELECT kind,actor,text,created_at FROM events WHERE room_id=? AND round_number=? ORDER BY id',
                            (room['id'],number)):
        lines.append(f'- {event["created_at"]} · {event["actor"]} · {event["text"]}')
    return '\n'.join(lines) + '\n'


class Hub:
    def __init__(self, path):
        self.path = path
        self.groups: dict[int, set[WebSocket]] = {}
        self.typing: dict[int, dict[WebSocket, str]] = {}
        self.account_groups: dict[int, set[WebSocket]] = {}

    async def notify_account(self, user_id, payload):
        user_id = int(user_id)
        sockets = self.account_groups.get(user_id)
        if not sockets:
            return
        for ws in list(sockets):
            try:
                with db_open(self.path) as db:
                    current = auth(db, ws.cookies.get(COOKIE))
                if int(current['id']) != user_id:
                    raise HTTPException(401, '登录会话已失效。')
                await ws.send_json(payload)
            except Exception:
                sockets.discard(ws)
                try:
                    await ws.close(code=1008, reason='登录会话已失效，请重新登录。')
                except Exception:
                    pass
        if not sockets and self.account_groups.get(user_id) is sockets:
            self.account_groups.pop(user_id, None)

    async def notify_accounts(self, user_ids, payload):
        for user_id in sorted({int(value) for value in user_ids if value is not None}):
            await self.notify_account(user_id, payload)

    async def revoke_session(self, token):
        if not token:
            return
        for user_id, sockets in list(self.account_groups.items()):
            for ws in list(sockets):
                if ws.cookies.get(COOKIE) == token:
                    sockets.discard(ws)
                    try:
                        await ws.close(code=1008, reason='登录已退出。')
                    except Exception:
                        pass
            if not sockets and self.account_groups.get(user_id) is sockets:
                self.account_groups.pop(user_id, None)
        for room_id, sockets in list(self.groups.items()):
            for ws in list(sockets):
                if ws.cookies.get(COOKIE) == token:
                    sockets.discard(ws)
                    self.typing.get(room_id, {}).pop(ws, None)
                    try:
                        await ws.close(code=1008, reason='登录已退出。')
                    except Exception:
                        pass

    async def notify(self, room_id, reason):
        for ws in list(self.groups.get(room_id, set())):
            try:
                # 登出/会话失效后，不再向旧 WebSocket 推送房间变更。
                with db_open(self.path) as db:
                    user = auth(db, ws.cookies.get(COOKIE))
                    room, _ = permission(db, room_id, user)
                await ws.send_json({'type':'room_updated','room_id':room_id,'reason':reason,
                                    'match_number':room['match_number']})
            except Exception:
                self.groups.get(room_id, set()).discard(ws)
                try:
                    await ws.close(code=1008,reason='房间已删除' if reason=='room_deleted' else '')
                except Exception:
                    pass

    async def notify_chat(self, room_id, message):
        for ws in list(self.groups.get(room_id,set())):
            try:
                with db_open(self.path) as db:
                    user=auth(db,ws.cookies.get(COOKIE))
                    room=require_chat_access(db,room_id,user)
                    if room['status']!='open' or room['match_number']!=message['match_number']:
                        continue
                await ws.send_json({'type':'chat_message','room_id':room_id,
                                    'match_number':message['match_number'],'message':message})
            except HTTPException as exc:
                if exc.status_code==401:
                    self.groups.get(room_id,set()).discard(ws)
                    try: await ws.close(code=1008)
                    except Exception: pass
            except Exception:
                self.groups.get(room_id,set()).discard(ws)

    async def clear_chat(self, room_id, match_number):
        for ws in list(self.groups.get(room_id,set())):
            try:
                with db_open(self.path) as db:
                    user=auth(db,ws.cookies.get(COOKIE))
                    require_chat_access(db,room_id,user)
                await ws.send_json({'type':'chat_cleared','room_id':room_id,'match_number':match_number})
            except HTTPException as exc:
                if exc.status_code==401:
                    self.groups.get(room_id,set()).discard(ws)
                    try: await ws.close(code=1008)
                    except Exception: pass
            except Exception:
                self.groups.get(room_id,set()).discard(ws)

    async def revoke_user(self, user_id):
        user_id = int(user_id)
        account_sockets = self.account_groups.get(user_id)
        if account_sockets:
            for ws in list(account_sockets):
                account_sockets.discard(ws)
                try:
                    await ws.close(code=1008, reason='登录会话已失效，请重新登录。')
                except Exception:
                    pass
            if self.account_groups.get(user_id) is account_sockets:
                self.account_groups.pop(user_id, None)
        for room_id, sockets in list(self.groups.items()):
            for ws in list(sockets):
                try:
                    with db_open(self.path) as db:
                        user = auth(db, ws.cookies.get(COOKIE))
                    if int(user['id']) == user_id:
                        sockets.discard(ws)
                        self.typing.get(room_id, {}).pop(ws, None)
                        await ws.close(code=1008, reason='密码已修改，请重新登录。')
                except HTTPException:
                    sockets.discard(ws)
                    self.typing.get(room_id, {}).pop(ws, None)
                    try:
                        await ws.close(code=1008, reason='登录会话已失效')
                    except Exception:
                        pass
                except Exception:
                    sockets.discard(ws)
                    self.typing.get(room_id, {}).pop(ws, None)

    async def typing_status(self, room_id):
        # Only active human contestants receive typing info; never judges, AI or admin observers.
        active = self.typing.get(room_id,{})
        for ws in list(self.groups.get(room_id,set())):
            try:
                with db_open(self.path) as db:
                    u=auth(db,ws.cookies.get(COOKIE))
                    room,mine=permission(db,room_id,u)
                    if not mine:
                        continue
                    rnd=current_round(db,room)
                    roster=set(aliases(db,room_id)[2])
                    states={alias:True for alias in active.values() if alias in roster and rnd['status']=='collecting'}
                    await ws.send_json({'type':'typing_status','room_id':room_id,
                                        'round':rnd['number'],'match_number':room['match_number'],'states':states})
            except Exception:
                self.groups.get(room_id,set()).discard(ws)



def create_app(db_path=None):
    path = Path(db_path or os.getenv('DB_PATH', str(DATABASE)))
    init_db(path)
    app = FastAPI(title='图灵测试多人主持台', docs_url=None, redoc_url=None)

    @app.exception_handler(RequestValidationError)
    async def recovery_validation_error_handler(request: Request, exc: RequestValidationError):
        if request.url.path in ('/api/me/recovery', '/api/account-recovery/reset'):
            # Pydantic's default error payload includes the raw invalid input.
            # Never echo a malformed body that may contain a password or recovery code.
            client_ip = request.client.host if request.client else 'unknown'
            with connection(immediate=True) as db:
                allowed = reserve_recovery_attempt(db, None, client_ip)
                if allowed:
                    record_recovery_failure(db, None, client_ip)
            if not allowed:
                return JSONResponse(
                    status_code=429,
                    content={'detail':'恢复请求过于频繁，请 15 分钟后重试。'},
                )
            message = ('恢复信息无效或已失效。'
                       if request.url.path == '/api/account-recovery/reset'
                       else '请求格式无效。')
            return JSONResponse(status_code=422, content={'detail':message})
        return await request_validation_exception_handler(request, exc)

    app.state.path = path
    app.state.hub = Hub(path)
    async def model_call(profile, messages, api_key, preflight=None, operation_id=None):
        loop = asyncio.get_running_loop()
        if getattr(app.state, 'model_semaphore_loop', None) is not loop:
            app.state.model_semaphore = asyncio.Semaphore(4)
            app.state.model_semaphore_loop = loop
        async with app.state.model_semaphore:
            if operation_id is None:
                if preflight is not None:
                    preflight_result=preflight()
                    if preflight_result is not True:
                        reason=preflight_result if isinstance(preflight_result,str) else ''
                        raise ModelCallCancelled(reason)
            else:
                outcome=None
                outcome_reason=''
                room_id=None
                cancel_reason=''
                with connection(immediate=True) as db:
                    task=db.execute('SELECT * FROM model_operation_tasks WHERE id=?',(operation_id,)).fetchone()
                    if not task or task['state']!='queued':
                        outcome='stale'
                        outcome_reason='模型任务已不再处于排队状态。'
                    else:
                        room_id=task['room_id']
                        if task['workflow_id'] is not None:
                            workflow=db.execute('SELECT state,execution_generation FROM round_workflows WHERE id=?',
                                                 (task['workflow_id'],)).fetchone()
                            if (not workflow or workflow['execution_generation']!=task['workflow_generation'] or
                                    workflow['state'] not in ('generating_questions','starting_round','generating_answers')):
                                outcome='stale'
                                outcome_reason='比赛工作流执行代次已变化；旧模型任务未发送。'
                        if outcome is None and preflight is not None:
                            preflight_result=preflight()
                            if preflight_result is not True:
                                outcome_reason=preflight_result if isinstance(preflight_result,str) else ''
                                outcome='stale'
                        if outcome is None:
                            room=db.execute('SELECT * FROM rooms WHERE id=?',(room_id,)).fetchone() if room_id is not None else None
                            if room_id is not None and (not room or room['match_number']!=task['match_number']):
                                outcome_reason='房间或比赛场次已变化；未向服务商发送请求。'
                                outcome='stale'
                            elif room_id is not None:
                                attempts=model_request_count(db,room_id,task['match_number'])
                                limit=room['model_request_limit']
                                if limit is not None and attempts>=limit:
                                    outcome='blocked'
                            if outcome is not None:
                                finish_model_operation_in_db(
                                    db,operation_id,outcome,error=outcome_reason or
                                    ('本场模型请求次数已达上限；请提高上限或手动转录。' if outcome=='blocked' else
                                     '排队期间权限、配置或比赛上下文发生变化；未向服务商发送请求。'))
                            else:
                                now=operation_timestamp()
                                try:
                                    queued=datetime.fromisoformat(task['queued_at'])
                                    wait_ms=max(0,int((datetime.now(timezone.utc)-queued).total_seconds()*1000))
                                except (TypeError,ValueError):
                                    wait_ms=0
                                db.execute("""UPDATE model_operation_tasks SET state='requesting',
                                    request_started_at=?,queue_ms=?,updated_at=?
                                    WHERE id=? AND state='queued'""",(now,wait_ms,now,operation_id))
                if outcome is not None:
                    if room_id is not None:
                        await app.state.hub.notify(room_id,'model_operation_updated')
                    if outcome=='blocked':
                        raise ModelRequestLimitReached('本场模型请求次数已达上限；请提高上限或手动转录。')
                    raise ModelCallCancelled(outcome_reason or '排队期间权限、配置或比赛上下文发生变化；未向服务商发送请求。')
                await notify_model_operation(operation_id)

            started=time.perf_counter()
            try:
                result=await chat_completion(profile,messages,api_key)
            except Exception as exc:
                if operation_id is not None:
                    now=operation_timestamp()
                    with connection(immediate=True) as db:
                        db.execute("""UPDATE model_operation_tasks SET state='failed',
                            request_finished_at=?,finished_at=?,duration_ms=?,request_succeeded=0,
                            error_message=?,result_applied=0,updated_at=?
                            WHERE id=? AND state='requesting'""",
                            (now,now,round((time.perf_counter()-started)*1000),
                             operation_error_message(exc),now,operation_id))
                    await notify_model_operation(operation_id)
                raise

            if operation_id is not None:
                now=operation_timestamp()
                usage=result.get('usage') if isinstance(result,dict) else {}
                usage=usage if isinstance(usage,dict) else {}
                prompt=usage.get('prompt_tokens')
                completion=usage.get('completion_tokens')
                total=usage.get('total_tokens')
                known=any(value is not None for value in (prompt,completion,total))
                with connection(immediate=True) as db:
                    db.execute("""UPDATE model_operation_tasks SET request_finished_at=?,
                        duration_ms=?,request_succeeded=1,usage_known=?,
                        prompt_tokens=?,completion_tokens=?,total_tokens=?,updated_at=?
                        WHERE id=? AND state='requesting'""",
                        (now,round((time.perf_counter()-started)*1000),1 if known else 0,
                         prompt,completion,total,now,operation_id))
                await notify_model_operation(operation_id)
            return result

    app.mount('/static', StaticFiles(directory=ROOT/'static'), name='static')

    @app.middleware('http')
    async def security_headers(request, call_next):
        response = await call_next(request)
        response.headers['X-Content-Type-Options'] = 'nosniff'
        response.headers['X-Frame-Options'] = 'DENY'
        response.headers['Referrer-Policy'] = 'same-origin'
        if request.url.path.startswith('/api/') or request.url.path == '/':
            response.headers['Cache-Control'] = 'no-store'
        return response

    @contextmanager
    def connection(immediate=False):
        db = db_open(path)
        try:
            if immediate:
                db.execute('BEGIN IMMEDIATE')
            yield db
            db.commit()
        except Exception:
            db.rollback()
            raise
        finally:
            db.close()


    def operation_timestamp():
        return datetime.now(timezone.utc).isoformat(timespec='milliseconds')

    def operation_error_message(error):
        if isinstance(error, ModelAPIError):
            message=str(error)
        elif isinstance(error, HTTPException):
            message=str(error.detail)
        elif isinstance(error, str):
            message=error.strip() or '模型调用失败，请检查配置或稍后重试。'
        else:
            message='模型调用失败，请检查配置或稍后重试。'
        return message.replace('\n',' ')[:500]

    def create_model_operation_task(db, *, purpose, target_type, target_key, target_label,
                                    profile, trigger_user_id, room_id=None, match_number=None,
                                    round_number=None, context_revision=None, retry_of=None,
                                    idempotency_key=None, workflow_id=None, workflow_generation=None):
        raw_key=str(idempotency_key or '').strip()
        if len(raw_key)>128: raise HTTPException(422,'Idempotency-Key 长度不能超过 128 个字符。')
        supplied_key=raw_key or None
        profile_hash=model_profile_snapshot_hash(profile)
        scope_key=json.dumps([int(trigger_user_id),purpose,target_type,str(target_key),
            int(room_id) if room_id is not None else None,
            int(match_number) if match_number is not None else None,
            int(round_number) if round_number is not None else None],
            ensure_ascii=False,separators=(',',':'))
        persona_snapshot_id=profile.get('_persona_snapshot_id')
        fingerprint_payload=[int(profile['id']),profile_hash,context_revision,
            int(retry_of) if retry_of is not None else None,workflow_id,workflow_generation,persona_snapshot_id]
        request_fingerprint=hashlib.sha256(json.dumps(
            fingerprint_payload,ensure_ascii=False,separators=(',',':')).encode('utf-8')).hexdigest()
        if supplied_key:
            previous=db.execute("""SELECT i.request_fingerprint,t.id,t.state
                FROM model_operation_idempotency i JOIN model_operation_tasks t ON t.id=i.operation_id
                WHERE i.scope_key=? AND i.idempotency_key=?""",(scope_key,supplied_key)).fetchone()
            if previous:
                if previous['request_fingerprint']!=request_fingerprint:
                    raise HTTPException(409,'同一 Idempotency-Key 已用于不同的模型请求输入；请为新的尝试生成新键。')
                return int(previous['id']),False,previous['state'],True
        if purpose=='connection_test':
            active=db.execute("""SELECT id,state,profile_id,profile_snapshot_hash,context_revision,retry_of
                FROM model_operation_tasks WHERE purpose='connection_test'
                  AND profile_owner_user_id=? AND profile_id=?
                  AND state IN ('queued','requesting') ORDER BY id DESC LIMIT 1""",
                (profile['owner_user_id'],profile['id'])).fetchone()
        else:
            active=db.execute("""SELECT id,state,profile_id,profile_snapshot_hash,context_revision,retry_of
                FROM model_operation_tasks WHERE room_id=? AND match_number=? AND round_number=? AND purpose=?
                  AND target_type=? AND target_key=? AND state IN ('queued','requesting')
                ORDER BY id DESC LIMIT 1""",
                (room_id,match_number,round_number,purpose,target_type,str(target_key))).fetchone()
        if active:
            same_input=(active['profile_id']==profile['id'] and active['profile_snapshot_hash']==profile_hash
                and active['context_revision']==context_revision and active['retry_of']==retry_of)
            if supplied_key and same_input:
                db.execute('''INSERT OR IGNORE INTO model_operation_idempotency(
                    scope_key,idempotency_key,request_fingerprint,operation_id,created_at)
                    VALUES(?,?,?,?,?)''',(scope_key,supplied_key,request_fingerprint,int(active['id']),operation_timestamp()))
            return int(active['id']),False,active['state'],False
        now=operation_timestamp()
        profile_name=profile.get('profile_name') or profile.get('name') or '个人模型配置'
        model_name=profile.get('model_name') or profile.get('model') or '未知模型'
        credential_version_hash=(hashlib.sha256(profile['api_key_encrypted'].encode('utf-8')).hexdigest()
            if persona_snapshot_id is not None and profile.get('api_key_encrypted') else None)
        previous_credential=db.execute('''SELECT credential_version_hash FROM model_operation_tasks
            WHERE persona_snapshot_id=? AND credential_version_hash IS NOT NULL ORDER BY id DESC LIMIT 1''',
            (persona_snapshot_id,)).fetchone() if persona_snapshot_id is not None else None
        credential_version_changed=bool(previous_credential and previous_credential['credential_version_hash']!=credential_version_hash)
        cur=db.execute('''INSERT INTO model_operation_tasks(
            room_id,match_number,round_number,purpose,target_type,target_key,target_label,
            profile_id,profile_owner_user_id,trigger_user_id,profile_name,model_name,
            profile_snapshot_hash,context_revision,state,retry_of,workflow_id,workflow_generation,
            persona_snapshot_id,credential_version_hash,credential_version_changed,
            idempotency_key,queued_at,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'queued',?,?,?,?,?,?,?,?,?)''',
            (room_id,match_number,round_number,purpose,target_type,str(target_key),target_label,
             profile['id'],profile['owner_user_id'],trigger_user_id,profile_name,model_name,
             profile_hash,context_revision,retry_of,workflow_id,workflow_generation,
             persona_snapshot_id,credential_version_hash,1 if credential_version_changed else 0,
             (supplied_key or secrets.token_urlsafe(18))[:128],now,now))
        operation_id=int(cur.lastrowid)
        if supplied_key:
            db.execute('''INSERT INTO model_operation_idempotency(
                scope_key,idempotency_key,request_fingerprint,operation_id,created_at)
                VALUES(?,?,?,?,?)''',(scope_key,supplied_key,request_fingerprint,operation_id,now))
        return operation_id,True,'queued',False

    def replay_model_operation_result(db, operation_id, profile):
        task=db.execute('SELECT * FROM model_operation_tasks WHERE id=?',(operation_id,)).fetchone()
        if not task: raise HTTPException(409,'原模型任务已不存在；请确认当前比赛状态后重新操作。')
        if task['state']=='failed':
            raise HTTPException(502,task['error_message'] or '原模型请求失败；如需再次尝试，请发起新的操作。')
        if task['state'] in ('queued','requesting'):
            raise HTTPException(409,'该幂等请求仍在处理中；请查看模型调用记录，不要发起新的模型请求。')
        if task['state'] in ('blocked','stale','interrupted'):
            raise HTTPException(409,task['error_message'] or '原模型任务未完成；如需再次尝试，请发起新的操作。')
        if task['state']!='completed' or not task['request_succeeded']:
            raise HTTPException(502,task['error_message'] or '原模型请求未成功；如需再次尝试，请发起新的操作。')
        usage={}
        if task['usage_known']:
            usage={'prompt_tokens':task['prompt_tokens'],'completion_tokens':task['completion_tokens'],'total_tokens':task['total_tokens']}
        return {'ok':True,'state':task['state'],'replayed':True,'operation_id':int(task['id']),
                'model':profile.get('model_name') or profile.get('model'),'preview':'',
                'latency_ms':task['duration_ms'],'usage':usage}

    def finish_model_operation_in_db(db, operation_id, state, *, error=None, result_applied=False):
        now=operation_timestamp()
        db.execute('''UPDATE model_operation_tasks SET state=?,finished_at=?,updated_at=?,
            error_message=?,result_applied=?
            WHERE id=? AND state IN ('queued','requesting')''',
            (state,now,now,operation_error_message(error) if error else None,
             1 if result_applied else 0,operation_id))

    def finish_model_operation(operation_id, state, *, error=None, result_applied=False):
        with connection(immediate=True) as db:
            row=db.execute('SELECT room_id FROM model_operation_tasks WHERE id=?',(operation_id,)).fetchone()
            if not row:
                return None
            room_id=row['room_id']
            finish_model_operation_in_db(db,operation_id,state,error=error,result_applied=result_applied)
        return room_id

    async def finish_and_notify_model_operation(operation_id, state, *, error=None, result_applied=False):
        room_id=finish_model_operation(operation_id,state,error=error,result_applied=result_applied)
        if room_id is not None:
            await app.state.hub.notify(room_id,'model_operation_updated')

    async def notify_model_operation(operation_id):
        with connection() as db:
            row=db.execute('SELECT room_id FROM model_operation_tasks WHERE id=?',(operation_id,)).fetchone()
        if row and row['room_id'] is not None:
            await app.state.hub.notify(row['room_id'],'model_operation_updated')

    def match_seat_persona_snapshot(db, room_id, match_number, seat_type, seat_key):
        return db.execute('''SELECT * FROM match_seat_persona_snapshots
            WHERE room_id=? AND match_number=? AND seat_type=? AND seat_key=?''',
            (room_id,match_number,seat_type,str(seat_key))).fetchone()

    def load_frozen_model_profile(db, snapshot):
        if not snapshot or not snapshot['model_json']:
            return None
        model=json.loads(snapshot['model_json'])
        if not model or not model.get('profile_id') or not model.get('owner_user_id') or not model.get('model'):
            return None
        row=db.execute('''SELECT mp.api_key_encrypted,mp.owner_user_id,mp.ownership_issue,
                u.deleted_at AS owner_deleted_at FROM model_profiles mp
            LEFT JOIN users u ON u.id=mp.owner_user_id WHERE mp.id=?''',(model['profile_id'],)).fetchone()
        if not row or row['owner_user_id']!=model['owner_user_id'] or row['ownership_issue'] or row['owner_deleted_at']:
            return None
        profile=dict(model)
        profile.update({'id':model['profile_id'],'owner_user_id':model['owner_user_id'],
                        'api_key_encrypted':row['api_key_encrypted'],
                        'ownership_issue':row['ownership_issue'],'owner_deleted_at':row['owner_deleted_at'],
                        'profile_name':model.get('profile_name'),'model_name':model.get('model_name'),
                        '_persona_snapshot_id':snapshot['id'],
                        '_persona_snapshot_room_id':snapshot['room_id'],
                        '_persona_snapshot_match_number':snapshot['match_number'],
                        '_persona_snapshot_config_hash':snapshot['config_hash'],
                        '_persona':json.loads(snapshot['config_json']),
                        '_frozen_model_hash':hashlib.sha256(snapshot['model_json'].encode('utf-8')).hexdigest()})
        return profile

    def workflow_actor_valid(db, workflow):
        row=db.execute('SELECT * FROM round_workflows WHERE id=?',(workflow['id'],)).fetchone()
        if (not row or row['execution_generation']!=workflow['execution_generation'] or
                row['worker_token']!=workflow['worker_token'] or
                row['state'] not in ('generating_questions','starting_round','generating_answers')):
            return '比赛工作流已取消、过期或由新的执行代次接管。'
        actor=db.execute('SELECT * FROM users WHERE id=? AND deleted_at IS NULL',
                         (workflow['requester_user_id'],)).fetchone()
        room=db.execute('SELECT * FROM rooms WHERE id=?',(workflow['room_id'],)).fetchone()
        if not actor or not room or not can_manage_room(room,dict(actor)):
            return '工作流发起账号已停用或不再具有本房间管理权限。'
        if room['status']!='open' or room['match_number']!=workflow['match_number']:
            return '房间或比赛场次已变化，工作流不能继续。'
        if room['current_round']!=workflow['round_number']:
            return '当前轮次已变化，工作流不能继续。'
        if workflow_roster_revision(db,workflow['room_id'])!=workflow['roster_revision']:
            return '参赛名单或匿名代号已变化；请取消准备并重新入队。'
        return True

    def workflow_is_current(db, workflow):
        return workflow_actor_valid(db,workflow) is True

    def retryable_model_error(error):
        message=str(error)
        if '超时' in message or '无法安全连接模型服务' in message:
            return True
        return bool(re.search(r'HTTP (408|425|429|500|502|503|504)(?:\D|$)',message))

    async def execute_seat_model_task(*, profile, purpose, target_type, target_key,
                                      target_label, actor_id, session_hash, room_id,
                                      match_number, round_number, context_revision,
                                      messages, validate_context, apply_result,
                                      workflow=None, retry_of=None, idempotency_key=None,
                                      request_max_tokens=None, prequeued_task=None):
        workflow_id=workflow['id'] if workflow else None
        workflow_generation=workflow['execution_generation'] if workflow else None
        previous=None
        attempts=[]
        attempt_count=0
        request_attempt_count=0
        if workflow:
            with connection() as db:
                attempts=db.execute('''SELECT * FROM model_operation_tasks
                    WHERE workflow_id=? AND purpose=? AND target_type=? AND target_key=?
                    ORDER BY id''',(workflow_id,purpose,target_type,str(target_key))).fetchall()
            attempt_count=len(attempts)
            request_attempt_count=sum(1 for item in attempts if item['request_started_at'] is not None)
            previous=attempts[-1] if attempts else None
            if previous:
                if previous['state']=='completed' and previous['result_applied']:
                    return {'status':'generated','operation_id':previous['id'],'already_applied':True}
                if previous['state']=='interrupted' and not workflow['allow_unknown_retry']:
                    return {'status':'interrupted','operation_id':previous['id'],
                            'error':'服务重启时模型请求结果未知；核对比赛内容后，由房主明确确认是否重试。'}
                if previous['state']=='blocked':
                    with connection() as db:
                        current_room=db.execute('SELECT * FROM rooms WHERE id=?',(room_id,)).fetchone()
                        limit=current_room['model_request_limit'] if current_room else None
                        quota_still_blocked=(limit is not None and
                            model_request_count(db,room_id,match_number)>=limit)
                    if quota_still_blocked:
                        return {'status':'blocked','operation_id':previous['id'],
                                'error':previous['error_message'] or '模型请求被本场额度阻止；提高额度后可恢复。'}
                if (previous['state']=='failed' and
                        not retryable_model_error(previous['error_message'] or '') and
                        not workflow['manual_retry_authorized']):
                    return {'status':'failed','operation_id':previous['id'],
                            'error':previous['error_message'] or '模型调用失败；修复原因后可由房主手动恢复。'}
                if previous['state']=='stale':
                    return {'status':'skipped','operation_id':previous['id'],
                            'reason':previous['error_message'] or '旧模型任务已作废。'}
                if previous['state']=='requesting':
                    return {'status':'requesting','operation_id':previous['id'],
                            'reason':'该席位已有请求正在处理。'}
            if request_attempt_count>=3:
                return {'status':'failed','operation_id':previous['id'] if previous else None,
                        'error':'该席位已达到最多 3 次实际模型请求上限；自动与人工重试共用此上限。'}
        max_attempts=max(1,3-request_attempt_count) if workflow else 1
        attempt_no=max(1,attempt_count+1)
        parent_id=(previous['id'] if previous and previous['state'] in ('failed','interrupted','blocked')
                   else retry_of)
        for attempt in range(max_attempts):
            if workflow:
                with connection() as db:
                    current=workflow_actor_valid(db,workflow)
                if current is not True:
                    return {'status':'skipped','reason':str(current)}
            attempt_key=(f'workflow:{workflow_id}:{purpose}:{target_type}:{target_key}:{attempt_no}'
                         if workflow else idempotency_key)
            if attempt==0 and prequeued_task is not None:
                operation_id=prequeued_task['operation_id'];created=prequeued_task['created']
                active_state=prequeued_task['state'];replayed=prequeued_task['replayed']
            else:
                with connection(immediate=True) as task_db:
                    if workflow is None:
                        active_workflow=task_db.execute("""SELECT 1 FROM round_workflows
                            WHERE room_id=? AND match_number=? AND round_number=?
                              AND state IN ('queued','generating_questions','starting_round','generating_answers',
                                            'waiting_input','blocked','failed') LIMIT 1""",
                            (room_id,match_number,round_number)).fetchone()
                        if active_workflow:
                            return {'status':'skipped','reason':'本轮已进入服务端工作流，独立模型任务不得绕过工作流。'}
                    operation_id,created,active_state,replayed=create_model_operation_task(
                        task_db,purpose=purpose,target_type=target_type,target_key=target_key,
                        target_label=target_label,profile=profile,trigger_user_id=actor_id,
                        room_id=room_id,match_number=match_number,round_number=round_number,
                        context_revision=context_revision,retry_of=parent_id,
                        idempotency_key=attempt_key,workflow_id=workflow_id,
                        workflow_generation=workflow_generation)
            if not created:
                with connection() as db:
                    row=db.execute('SELECT state,result_applied,error_message FROM model_operation_tasks WHERE id=?',
                                   (operation_id,)).fetchone()
                current_state=row['state'] if row else active_state
                error=(row['error_message'] if row else None) or '该席位已有相同幂等键或进行中的模型任务。'
                if replayed and current_state=='completed' and row and row['result_applied']:
                    return {'status':'generated','operation_id':operation_id,'already_applied':True,'replayed':True}
                if replayed and current_state=='failed':
                    return {'status':'failed','operation_id':operation_id,'error':error,'replayed':True}
                if replayed and current_state=='blocked':
                    return {'status':'blocked','operation_id':operation_id,'error':error,'replayed':True}
                if replayed and current_state=='interrupted':
                    return {'status':'interrupted','operation_id':operation_id,'error':error,'replayed':True}
                if replayed and current_state in ('stale','completed'):
                    return {'status':'skipped','operation_id':operation_id,'reason':error,'replayed':True}
                return {'status':current_state,'operation_id':operation_id,'reason':error,
                        **({'replayed':True} if replayed else {})}
            try:
                key=decrypt_api_key(profile['api_key_encrypted'])
                def preflight():
                    with connection() as db:
                        if workflow:
                            actor_status=workflow_actor_valid(db,workflow)
                            if actor_status is not True:
                                return actor_status
                        elif not model_call_actor_valid(db,room_id,actor_id,session_hash):
                            return '登录会话或房间管理权限已失效；未向服务商发送请求。'
                        if not model_profile_snapshot_valid(db,profile):
                            return '模型配置、凭据或配置所属账号已变化；未向服务商发送请求。'
                        return validate_context(db)
                request_profile=dict(profile)
                if request_max_tokens is not None:
                    request_profile['max_tokens']=int(request_max_tokens)
                result=await model_call(request_profile,messages,key,preflight,operation_id=operation_id)
                parsed=result['text']
                with connection(immediate=True) as db:
                    if workflow:
                        actor_status=workflow_actor_valid(db,workflow)
                        if actor_status is not True:
                            finish_model_operation_in_db(db,operation_id,'stale',error=actor_status)
                            return {'status':'skipped','operation_id':operation_id,'reason':actor_status}
                    elif not model_call_actor_valid(db,room_id,actor_id,session_hash):
                        error='生成期间登录会话或房间管理权限已失效，旧结果未保存。'
                        finish_model_operation_in_db(db,operation_id,'stale',error=error)
                        return {'status':'skipped','operation_id':operation_id,'reason':error}
                    if not model_profile_snapshot_valid(db,profile):
                        error='生成期间模型配置、凭据或配置所属账号已变化，旧结果未保存。'
                        finish_model_operation_in_db(db,operation_id,'stale',error=error)
                        return {'status':'skipped','operation_id':operation_id,'reason':error}
                    context_status=validate_context(db)
                    if context_status is not True:
                        finish_model_operation_in_db(db,operation_id,'stale',error=context_status)
                        return {'status':'skipped','operation_id':operation_id,'reason':context_status}
                    apply_result(db,parsed,result)
                    finish_model_operation_in_db(db,operation_id,'completed',result_applied=True)
                await app.state.hub.notify(room_id,'model_operation_updated')
                return {'status':'generated','operation_id':operation_id,'usage':result.get('usage') or {}}
            except ModelRequestLimitReached as exc:
                return {'status':'blocked','operation_id':operation_id,'error':str(exc)}
            except ModelCallCancelled as exc:
                return {'status':'skipped','operation_id':operation_id,'reason':str(exc)}
            except ModelAPIError as exc:
                await finish_and_notify_model_operation(operation_id,'failed',error=exc)
                if workflow and retryable_model_error(exc) and attempt+1<max_attempts:
                    await asyncio.sleep(WORKFLOW_RETRY_DELAYS[min(attempt,1)])
                    parent_id=operation_id
                    attempt_no+=1
                    continue
                return {'status':'failed','operation_id':operation_id,'error':str(exc)}
            except HTTPException as exc:
                await finish_and_notify_model_operation(operation_id,'failed',error=exc)
                return {'status':'failed','operation_id':operation_id,'error':str(exc.detail)}
            except Exception as exc:
                await finish_and_notify_model_operation(operation_id,'failed',error=exc)
                return {'status':'failed','operation_id':operation_id,
                        'error':'模型调用失败或返回内容无效，请检查配置或稍后重试。'}
        return {'status':'failed','operation_id':parent_id,'error':'该席位已达到最多 3 次实际模型请求上限。'}

    async def generate_ai_judge_questions_shared(room_id, actor_id, session_hash=None,
                                                  target_judge_id=None, retry_of=None,
                                                  workflow=None, idempotency_key=None):
        with connection(immediate=True) as db:
            room=db.execute('SELECT * FROM rooms WHERE id=?',(room_id,)).fetchone()
            if not room or room['status']!='open' or room['verdict_locked_at']:
                raise HTTPException(409,'比赛已结束或裁判判断已锁定，不能生成 AI 裁判问题。')
            ensure_persona_participant_roster_unchanged(db,room)
            if workflow:
                actor_status=workflow_actor_valid(db,workflow)
                if actor_status is not True:
                    return {'generated':0,'skipped':1,'blocked':0,'failed':[],
                            'results':[{'status':'skipped','reason':str(actor_status)}]}
            else:
                active=db.execute("""SELECT 1 FROM round_workflows
                    WHERE room_id=? AND match_number=? AND round_number=?
                      AND state IN ('queued','generating_questions','starting_round','generating_answers',
                                    'waiting_input','blocked','failed') LIMIT 1""",
                    (room_id,room['match_number'],room['current_round'])).fetchone()
                if active:
                    raise HTTPException(409,'本轮已有服务端工作流，请使用工作流恢复或取消入口。')
            rnd=current_round(db,room)
            if rnd['status']!='draft':
                raise HTTPException(409,'当前轮次已经开始作答，不能再生成 AI 裁判问题。')
            roster=aliases(db,room_id)[2]
            if len(roster)<2:
                raise HTTPException(409,'至少需要两名在场参赛者才能生成 AI 裁判问题。')
            if target_judge_id is not None and not db.execute(
                    'SELECT 1 FROM ai_judges WHERE room_id=? AND id=? AND removed_at IS NULL',(room_id,target_judge_id)).fetchone():
                raise HTTPException(404,'AI 裁判席不存在。')
            if not is_match_persona_frozen(db,room_id,room['match_number']):
                freeze_match_personas(db,room,source='question_generation',
                    participant_roster_revision=participant_roster_revision(db,room_id))
            rows=db.execute('''SELECT j.id AS judge_id,j.label,j.model_profile_id,
                    mp.*,u.deleted_at AS owner_deleted_at,q.id AS question_id
                FROM ai_judges j
                LEFT JOIN model_profiles mp ON mp.id=j.model_profile_id
                LEFT JOIN users u ON u.id=mp.owner_user_id
                LEFT JOIN ai_judge_questions q ON q.room_id=j.room_id AND q.round_number=? AND q.ai_judge_id=j.id
                WHERE j.room_id=? AND j.removed_at IS NULL ORDER BY j.id''',(rnd['number'],room_id)).fetchall()
            if target_judge_id is not None:
                rows=[row for row in rows if row['judge_id']==target_judge_id]
            match_number=room['match_number']
            round_number=rnd['number']
            history_rounds=5
            history=anonymous_match_packet(db,room_id,round_number-1,history_rounds)
            roster_revision=participant_roster_revision(db,room_id)
            results=[]
            profiles=[]
            for raw in rows:
                profile=dict(raw)
                snapshot=match_seat_persona_snapshot(db,room_id,match_number,'judge',profile['judge_id'])
                if is_match_persona_frozen(db,room_id,match_number) and not snapshot:
                    results.append({'judge_id':profile['judge_id'],'label':profile['label'],
                        'status':'skipped','reason':'本场冻结的人设快照缺失；为避免读取可变配置，已停止调用。'})
                    continue
                persona=json.loads(snapshot['config_json']) if snapshot else persona_config_from_row(profile,'judge')
                if snapshot and profile['model_profile_id'] is not None:
                    frozen_profile=load_frozen_model_profile(db,snapshot)
                    if not frozen_profile:
                        results.append({'judge_id':profile['judge_id'],'label':profile['label'],
                            'status':'skipped','reason':'本场冻结的模型配置或所属账号已不可用；请修复凭据后重试。'})
                        continue
                    frozen_profile.update({key:profile[key] for key in
                        ('judge_id','label','model_profile_id','question_id') if key in profile})
                    profile=frozen_profile
                profile['_persona']=persona
                if profile['question_id'] is not None:
                    continue
                if profile['model_profile_id'] is None:
                    results.append({'judge_id':profile['judge_id'],'label':profile['label'],
                                    'status':'skipped','reason':'此 AI 裁判席尚未绑定个人模型配置；请绑定可用配置，或手动转录问题。'})
                    continue
                status=model_profile_credential_status(profile)
                if status!='ok':
                    reasons={'missing':'绑定的模型配置缺少 API Key，请在个人中心补录后保存。',
                             'needs_repair':'绑定的模型配置无法解密，请在个人中心重新录入 API Key。',
                             'key_unavailable':'服务器模型凭据密钥不可用，请联系管理员。',
                             'owner_unavailable':'绑定的模型配置或其所属账号不可用，请重新绑定可用配置。'}
                    results.append({'judge_id':profile['judge_id'],'label':profile['label'],
                                    'status':'skipped','reason':reasons.get(status,'绑定的模型配置不可用。')})
                    continue
                profiles.append(profile)
        for profile in profiles:
            persona=profile.get('_persona') or {}
            with connection() as history_db:
                seat_history=anonymous_match_packet(history_db,room_id,round_number-1,persona.get('history_rounds',5))
            profile['_task_history']=seat_history
            profile['_task_context_revision']=hashlib.sha256(
                (str(round_number)+'|'+','.join(roster)+'|'+seat_history).encode('utf-8')).hexdigest()
        if profiles and workflow is None:
            with connection(immediate=True) as task_db:
                active=task_db.execute("""SELECT 1 FROM round_workflows
                    WHERE room_id=? AND match_number=? AND round_number=?
                      AND state IN ('queued','generating_questions','starting_round','generating_answers',
                                    'waiting_input','blocked','failed') LIMIT 1""",
                    (room_id,match_number,round_number)).fetchone()
                if active: raise HTTPException(409,'本轮已有服务端工作流，请使用工作流恢复或取消入口。')
                for profile in profiles:
                    operation_id,created,active_state,replayed=create_model_operation_task(
                        task_db,purpose='judge_question',target_type='ai_judge',
                        target_key=profile['judge_id'],target_label=profile['label'],
                        profile=profile,trigger_user_id=actor_id,room_id=room_id,
                        match_number=match_number,round_number=round_number,
                        context_revision=profile['_task_context_revision'],retry_of=retry_of,
                        idempotency_key=idempotency_key)
                    profile['_prequeued_task']={'operation_id':operation_id,'created':created,
                        'state':active_state,'replayed':replayed}
        async def generate_one(profile):
            judge_id=profile['judge_id']
            persona=profile.get('_persona') or {}
            seat_history=profile.get('_task_history')
            context_revision=profile.get('_task_context_revision') or hashlib.sha256(
                (str(round_number)+'|'+','.join(roster)+'|'+seat_history).encode('utf-8')).hexdigest()
            def validate_context(db, judge_id=judge_id, profile=profile):
                current=db.execute('SELECT * FROM rooms WHERE id=?',(room_id,)).fetchone()
                if not current or current['match_number']!=match_number or current['status']!='open' or current['verdict_locked_at']:
                    return '房间或比赛场次已变化；未向服务商发送请求。'
                current_rnd=current_round(db,current)
                if current_rnd['number']!=round_number or current_rnd['status']!='draft':
                    return '当前轮次已变化或开始作答；未向服务商发送请求。'
                if aliases(db,room_id)[2]!=roster or participant_roster_revision(db,room_id)!=roster_revision:
                    return '参赛名单已变化；请取消准备并重新入队。'
                if anonymous_match_packet(db,room_id,round_number-1,persona.get('history_rounds',5))!=seat_history:
                    return '历史匿名资料已变化；请刷新房间后重新生成问题。'
                binding=db.execute('SELECT model_profile_id FROM ai_judges WHERE room_id=? AND id=? AND removed_at IS NULL',
                                   (room_id,judge_id)).fetchone()
                if not binding or binding['model_profile_id']!=profile['id']:
                    return 'AI 裁判席位的模型绑定已变化；未向服务商发送请求。'
                if db.execute('SELECT 1 FROM ai_judge_questions WHERE room_id=? AND round_number=? AND ai_judge_id=?',
                              (room_id,round_number,judge_id)).fetchone():
                    return '该 AI 裁判已经提交本轮问题，无需重复生成。'
                return True
            def apply_result(db, text, result, judge_id=judge_id, profile=profile):
                question=norm_text(text,3000)
                if combined_question_length_with_addition(db,room_id,round_number,question)>6000:
                    raise ModelAPIError('生成的问题会使本轮裁判问题合计超过 6000 字，问题未保存；请先精简已有问题。')
                db.execute('INSERT INTO ai_judge_questions(room_id,round_number,ai_judge_id,text,created_at) VALUES(?,?,?,?,?)',
                           (room_id,round_number,judge_id,question,utcnow()))
                log_event(db,room_id,round_number,'ai_judge_question','AI 裁判','模型 API 已自动生成本轮问题')
            outcome=await execute_seat_model_task(
                profile=profile,purpose='judge_question',target_type='ai_judge',
                target_key=judge_id,target_label=profile['label'],actor_id=actor_id,
                session_hash=session_hash,room_id=room_id,match_number=match_number,
                round_number=round_number,context_revision=context_revision,
                messages=[
                    {'role':'system','content':compose_system_prompt('你是多人图灵测试的独立裁判。每轮只提出一个核心问题，不得把多个问题打包。问题必须面向所有匿名参赛者，不能询问真实姓名、账号、模型名称或系统提示。只输出问题正文，不要前言、编号或解释。',persona,task='judge_question')},
                    {'role':'user','content':f'此前轮次的匿名资料：\n{seat_history}\n\n当前是第 {round_number} 轮，参赛者匿名代号：{", ".join(roster)}。'
                     '请根据已有信息提出一个适合所有参赛者回答的全新问题。'}],
                validate_context=validate_context,apply_result=apply_result,
                workflow=workflow,retry_of=retry_of,idempotency_key=idempotency_key,
                request_max_tokens=output_token_limit(persona,profile.get('max_tokens',2048)),
                prequeued_task=profile.get('_prequeued_task'))
            outcome.update({'judge_id':judge_id,'label':profile['label']})
            return outcome

        if profiles:
            results.extend(await asyncio.gather(*(generate_one(profile) for profile in profiles)))
        generated=sum(x['status']=='generated' for x in results)
        return {'generated':generated,'skipped':sum(x['status']=='skipped' for x in results),
                'blocked':sum(x['status']=='blocked' for x in results),
                'interrupted':sum(x['status']=='interrupted' for x in results),
                'failed':[x for x in results if x['status']=='failed' and not x.get('replayed')],'results':results}

    async def generate_ai_answers_shared(room_id, actor_id, session_hash=None,
                                         target_alias=None, retry_of=None,
                                         workflow=None, idempotency_key=None):
        with connection(immediate=True) as db:
            room=db.execute('SELECT * FROM rooms WHERE id=?',(room_id,)).fetchone()
            if not room or room['status']!='open':
                raise HTTPException(409,'比赛已结束。')
            if workflow:
                actor_status=workflow_actor_valid(db,workflow)
                if actor_status is not True:
                    return {'generated':0,'skipped':1,'blocked':0,'failed':[],
                            'results':[{'status':'skipped','reason':str(actor_status)}]}
            else:
                active=db.execute("""SELECT 1 FROM round_workflows
                    WHERE room_id=? AND match_number=? AND round_number=?
                      AND state IN ('queued','generating_questions','starting_round','generating_answers',
                                    'waiting_input','blocked','failed') LIMIT 1""",
                    (room_id,room['match_number'],room['current_round'])).fetchone()
                if active:
                    raise HTTPException(409,'本轮已有服务端工作流，请使用工作流恢复或取消入口。')
            rnd=current_round(db,room)
            if rnd['status']!='collecting':
                raise HTTPException(409,'只有本轮正在收集回答时才能生成 AI 回复。')
            if round_deadline_expired(rnd):
                return {'generated':0,'skipped':0,'blocked':0,'failed':[],
                        'timed_out':True,'results':[]}
            ensure_persona_participant_roster_unchanged(db,room)
            if not is_match_persona_frozen(db,room_id,room['match_number']):
                freeze_match_personas(db,room,source='answer_generation',
                    participant_roster_revision=participant_roster_revision(db,room_id))
            rows=db.execute('''SELECT ai.alias,ai.name AS ai_name,mp.*,
                    mp.name AS profile_name,mp.model AS model_name FROM ai_players ai
                JOIN model_profiles mp ON mp.id=ai.model_profile_id AND mp.ownership_issue IS NULL
                JOIN users profile_owner ON profile_owner.id=mp.owner_user_id AND profile_owner.deleted_at IS NULL
                LEFT JOIN answers a ON a.round_id=? AND a.alias=ai.alias
                WHERE ai.room_id=? AND ai.removed_at IS NULL AND a.id IS NULL ORDER BY ai.alias''',(rnd['id'],room_id)).fetchall()
            if target_alias is not None:
                rows=[row for row in rows if row['alias']==target_alias.upper()]
            match_number=room['match_number']
            round_number=rnd['number']
            question=rnd['question']
            profiles=[]
            results=[]
            for raw in rows:
                profile=dict(raw)
                snapshot=match_seat_persona_snapshot(db,room_id,match_number,'participant',profile['alias'])
                if is_match_persona_frozen(db,room_id,match_number) and not snapshot:
                    results.append({'alias':profile['alias'],'status':'skipped',
                        'reason':'本场冻结的人设快照缺失；为避免读取可变配置，已停止调用。'})
                    continue
                persona=json.loads(snapshot['config_json']) if snapshot else persona_config_from_row(profile,'participant')
                if snapshot:
                    frozen_profile=load_frozen_model_profile(db,snapshot)
                    if not frozen_profile:
                        results.append({'alias':profile['alias'],'status':'skipped',
                            'reason':'本场冻结的模型配置或所属账号已不可用；请修复凭据后重试。'})
                        continue
                    frozen_profile.update({key:profile[key] for key in ('alias','ai_name') if key in profile})
                    profile=frozen_profile
                profile['_persona']=persona
                profiles.append(profile)
            history_by_alias={profile['alias']:anonymous_player_history(db,room_id,profile['alias'],round_number-1,
                (profile.get('_persona') or {}).get('history_rounds',5)) for profile in profiles}
            roster_revision=participant_roster_revision(db,room_id)
            for profile in profiles:
                history=history_by_alias.get(profile['alias'],'（此前没有已完成轮次。）')
                profile['_task_context_revision']=hashlib.sha256((question+'\0'+history).encode('utf-8')).hexdigest()
            if profiles and workflow is None:
                active=db.execute("""SELECT 1 FROM round_workflows
                    WHERE room_id=? AND match_number=? AND round_number=?
                      AND state IN ('queued','generating_questions','starting_round','generating_answers',
                                    'waiting_input','blocked','failed') LIMIT 1""",
                    (room_id,match_number,round_number)).fetchone()
                if active:
                    raise HTTPException(409,'本轮已有服务端工作流，请使用工作流恢复或取消入口。')
                for profile in profiles:
                    operation_id,created,active_state,replayed=create_model_operation_task(
                        db,purpose='ai_answer',target_type='ai_player',target_key=profile['alias'],
                        target_label=f"{profile['alias']} · {profile.get('ai_name') or profile.get('name')}",
                        profile=profile,trigger_user_id=actor_id,room_id=room_id,
                        match_number=match_number,round_number=round_number,
                        context_revision=profile['_task_context_revision'],retry_of=retry_of,
                        idempotency_key=idempotency_key)
                    profile['_prequeued_task']={'operation_id':operation_id,'created':created,
                        'state':active_state,'replayed':replayed}

        async def generate_one(profile):
            alias=profile['alias']
            history=history_by_alias.get(alias,'（此前没有已完成轮次。）')
            persona=profile.get('_persona') or {}
            context_revision=profile.get('_task_context_revision') or hashlib.sha256((question+'\0'+history).encode('utf-8')).hexdigest()
            def validate_context(db, alias=alias, profile=profile, history=history):
                current=db.execute('SELECT * FROM rooms WHERE id=?',(room_id,)).fetchone()
                if not current or current['match_number']!=match_number or current['status']!='open':
                    return '房间或比赛场次已变化；未向服务商发送请求。'
                current_rnd=current_round(db,current)
                if (current_rnd['number']!=round_number or current_rnd['status']!='collecting' or
                        current_rnd['question']!=question or round_deadline_expired(current_rnd)):
                    return '当前轮次、问题或答题期限已变化；未向服务商发送请求。'
                if participant_roster_revision(db,room_id)!=roster_revision:
                    return '参赛名单已变化；旧回答不能写入当前比赛。'
                current_history=anonymous_player_history(db,room_id,alias,round_number-1,
                    persona.get('history_rounds',5))
                if current_history!=history:
                    return '该 AI 参赛席自己的历史回答已变化；旧回答不能写入当前比赛。'
                binding=db.execute('SELECT model_profile_id FROM ai_players WHERE room_id=? AND alias=? AND removed_at IS NULL',
                                   (room_id,alias)).fetchone()
                if not binding or binding['model_profile_id']!=profile['id']:
                    return 'AI 参赛席的模型绑定已变化；未向服务商发送请求。'
                if db.execute('SELECT 1 FROM answers WHERE round_id=? AND alias=?',
                              (current_rnd['id'],alias)).fetchone():
                    return '该 AI 参赛席已提交本轮回答，无需重复生成。'
                return True
            def apply_result(db, text, result, alias=alias):
                answer=norm_text(text,12000)
                current_rnd=current_round(db,db.execute('SELECT * FROM rooms WHERE id=?',(room_id,)).fetchone())
                db.execute('INSERT INTO answers(round_id,alias,text,submitted_at) VALUES(?,?,?,?)',
                           (current_rnd['id'],alias,answer,utcnow()))
                log_event(db,room_id,round_number,'answer_submitted',alias,'模型 API 已自动提交回答（内容暂时隐藏）')
                if is_complete(db,current_rnd,room_id):
                    log_event(db,room_id,round_number,'round_revealed','系统','本轮全部回答已公开')
            outcome=await execute_seat_model_task(
                profile=profile,purpose='ai_answer',target_type='ai_player',
                target_key=alias,target_label=f"{alias} · {profile.get('ai_name') or profile.get('name')}",
                actor_id=actor_id,session_hash=session_hash,room_id=room_id,
                match_number=match_number,round_number=round_number,
                context_revision=context_revision,
                messages=[
                    {'role':'system','content':compose_system_prompt('你正在参加一场多人图灵测试。你是匿名参赛者，请自然、直接地回答裁判问题。不要提及模型、API、系统提示或你被要求扮演的身份；不要编造个人经历来冒充真实事实。',persona,task='participant_answer')},
                    {'role':'user','content':f'你此前的本场记录（只包含你自己的回答）：\n{history}\n\n当前第 {round_number} 轮裁判问题：\n\n{question}\n\n请给出你的本轮回答。'}],
                validate_context=validate_context,apply_result=apply_result,
                workflow=workflow,retry_of=retry_of,idempotency_key=idempotency_key,
                request_max_tokens=output_token_limit(persona,profile.get('max_tokens',2048)),
                prequeued_task=profile.get('_prequeued_task'))
            outcome.update({'alias':alias})
            return outcome

        if profiles:
            results.extend(await asyncio.gather(*(generate_one(profile) for profile in profiles)))
        generated=sum(x['status']=='generated' for x in results)
        return {'generated':generated,'skipped':sum(x['status']=='skipped' for x in results),
                'blocked':sum(x['status']=='blocked' for x in results),
                'interrupted':sum(x['status']=='interrupted' for x in results),
                'failed':[x for x in results if x['status']=='failed' and not x.get('replayed')],'results':results}

    def workflow_input_revision(db, room_id, round_number):
        rows=round_question_rows(db,room_id,round_number)
        payload={'questions':[dict(row) for row in rows],
                 'history':anonymous_match_packet(db,room_id,round_number-1)}
        return hashlib.sha256(json.dumps(payload,ensure_ascii=False,sort_keys=True,
            separators=(',',':')).encode('utf-8')).hexdigest()

    def workflow_view(row):
        state=row['state']
        return {
            'id':row['id'],'mode':row['mode'],'state':state,'stage':row['stage'],
            'waiting_reason':row['waiting_reason'],'error_message':row['error_message'],
            'created_at':row['created_at'],'updated_at':row['updated_at'],
            'finished_at':row['finished_at'],
            'can_cancel':state in ('queued','generating_questions','starting_round',
                                   'generating_answers','waiting_input','blocked','failed'),
            'can_resume':state in ('blocked','failed') or
                (state=='waiting_input' and bool(row['waiting_reason'] and '结果未知' in row['waiting_reason'])),
            'requires_unknown_confirmation':bool(row['allow_unknown_retry']) is False and
                bool(row['waiting_reason'] and '结果未知' in row['waiting_reason']),
        }

    def create_round_workflow(db, room, user, rnd, *, mode, include_ai_questions, idempotency_key):
        key=str(idempotency_key or '').strip()
        if not key or len(key)>128:
            raise HTTPException(422,'必须提供 1～128 字符的 Idempotency-Key。')
        match_number=int(room['match_number'])
        round_number=int(rnd['number'])
        existing=db.execute('''SELECT * FROM round_workflows
            WHERE room_id=? AND match_number=? AND round_number=? AND idempotency_key=?''',
            (room['id'],match_number,round_number,key)).fetchone()
        if existing:
            return int(existing['id']),False,dict(existing)
        active=db.execute('''SELECT * FROM round_workflows
            WHERE room_id=? AND match_number=? AND round_number=?
              AND state IN ('queued','generating_questions','starting_round','generating_answers',
                            'waiting_input','blocked','failed')
            ORDER BY id DESC LIMIT 1''',(room['id'],match_number,round_number)).fetchone()
        if active:
            if (mode=='start' and active['mode']=='prepare_only' and
                    active['state'] in ('queued','waiting_input') and
                    (active['state']=='queued' or (active['waiting_reason'] or '').startswith('等待人工裁判问题'))):
                db.execute('''UPDATE round_workflows SET mode='start',
                    include_ai_questions=MAX(include_ai_questions,?),state='queued',stage='queued',
                    waiting_reason=NULL,error_message=NULL,finished_at=NULL,updated_at=?
                    WHERE id=?''',(1 if include_ai_questions else 0,operation_timestamp(),active['id']))
                active=db.execute('SELECT * FROM round_workflows WHERE id=?',(active['id'],)).fetchone()
            return int(active['id']),False,dict(active)
        active_tasks=db.execute("""SELECT COUNT(*) FROM model_operation_tasks
            WHERE room_id=? AND match_number=? AND round_number=?
              AND purpose IN ('judge_question','ai_answer')
              AND state IN ('queued','requesting')""",
            (room['id'],match_number,round_number)).fetchone()[0]
        if active_tasks:
            raise HTTPException(409,'本轮已有独立模型任务正在处理；请等待其结束后再创建服务端工作流。')
        ensure_persona_participant_roster_unchanged(db,room)
        freeze_match_personas(db,room,source='workflow',
            participant_roster_revision=participant_roster_revision(db,room['id']))
        now=operation_timestamp()
        roster_revision=workflow_roster_revision(db,room['id'])
        input_revision=workflow_input_revision(db,room['id'],round_number)
        cur=db.execute('''INSERT INTO round_workflows(
            room_id,match_number,round_number,mode,requester_user_id,requester_uid,
            idempotency_key,include_ai_questions,roster_revision,input_revision,
            state,stage,created_at,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,'queued','queued',?,?)''',
            (room['id'],match_number,round_number,mode,user['id'],user_uid(user['id']),
             key,1 if include_ai_questions else 0,roster_revision,input_revision,now,now))
        row=db.execute('SELECT * FROM round_workflows WHERE id=?',(cur.lastrowid,)).fetchone()
        return int(cur.lastrowid),True,dict(row)

    def update_workflow_state(workflow, state, *, waiting_reason=None, error=None, keep_worker=False):
        now=operation_timestamp()
        terminal=state in ('waiting_input','blocked','failed','completed','cancelled','stale')
        with connection(immediate=True) as db:
            db.execute('''UPDATE round_workflows SET state=?,stage=?,waiting_reason=?,error_message=?,
                worker_token=CASE WHEN ? THEN worker_token ELSE NULL END,
                finished_at=CASE WHEN ? THEN ? ELSE NULL END,updated_at=?
                WHERE id=? AND execution_generation=? AND worker_token=?''',
                (state,state,waiting_reason,error,1 if keep_worker else 0,
                 1 if terminal else 0,now,now,workflow['id'],
                 workflow['execution_generation'],workflow['worker_token']))
            changed=db.execute('SELECT changes()').fetchone()[0]
        return bool(changed)

    def claim_next_workflow():
        while True:
            with connection(immediate=True) as db:
                row=db.execute("""SELECT * FROM round_workflows WHERE state='queued'
                    ORDER BY id LIMIT 1""").fetchone()
                if not row:
                    return None
                room=db.execute('SELECT * FROM rooms WHERE id=?',(row['room_id'],)).fetchone()
                invalid=(not room or room['status']!='open' or
                         room['match_number']!=row['match_number'] or
                         room['current_round']!=row['round_number'])
                roster_changed=bool(room and workflow_roster_revision(db,row['room_id'])!=row['roster_revision'])
                if invalid or roster_changed:
                    now=operation_timestamp()
                    reason=('房间、场次或轮次已变化；旧工作流已作废。' if invalid else
                            '参赛名单、匿名代号或 AI 席位配置已变化；请取消准备并重新入队。')
                    db.execute("""UPDATE round_workflows SET state='stale',stage='stale',
                        worker_token=NULL,waiting_reason=NULL,error_message=?,finished_at=?,updated_at=?
                        WHERE id=? AND state='queued'""",(reason,now,now,row['id']))
                    continue
                generation=int(row['execution_generation'])+1
                token=secrets.token_urlsafe(24)
                now=operation_timestamp()
                db.execute("""UPDATE round_workflows SET state='generating_questions',
                    stage='generating_questions',execution_generation=?,worker_token=?,
                    worker_started_at=?,waiting_reason=NULL,error_message=NULL,updated_at=?
                    WHERE id=? AND state='queued'""",
                    (generation,token,now,now,row['id']))
                db.execute('''UPDATE model_operation_tasks SET workflow_generation=?
                    WHERE workflow_id=? AND state='queued' AND request_started_at IS NULL''',
                    (generation,row['id']))
                claimed=db.execute('SELECT * FROM round_workflows WHERE id=?',(row['id'],)).fetchone()
                return dict(claimed)

    def wake_waiting_workflow(db, room_id, match_number, round_number):
        rows=db.execute('''SELECT * FROM round_workflows
            WHERE room_id=? AND match_number=? AND round_number=?
              AND state='waiting_input' ORDER BY id DESC''',
            (room_id,match_number,round_number)).fetchall()
        queued=[]
        for row in rows:
            if workflow_roster_revision(db,room_id)!=row['roster_revision']:
                now=operation_timestamp()
                db.execute("""UPDATE round_workflows SET state='stale',stage='stale',
                    waiting_reason=NULL,error_message=?,finished_at=?,updated_at=? WHERE id=?""",
                    ('参赛名单或匿名代号已变化；旧工作流已作废。',now,now,row['id']))
                continue
            questions=round_question_rows(db,room_id,round_number)
            if not questions:
                continue
            now=operation_timestamp()
            db.execute("""UPDATE round_workflows SET state='queued',stage='queued',
                input_revision=?,waiting_reason=NULL,error_message=NULL,updated_at=?
                WHERE id=? AND state='waiting_input'""",
                (workflow_input_revision(db,room_id,round_number),now,row['id']))
            queued.append(int(row['id']))
        return queued

    def self_deadline_reached(room_id, round_number):
        with connection() as db:
            room=db.execute('SELECT * FROM rooms WHERE id=?',(room_id,)).fetchone()
            if not room:
                return False
            rnd=current_round(db,room,round_number)
            return rnd['status']=='collecting' and round_deadline_expired(rnd)

    async def process_round_workflow(workflow):
        workflow_id=workflow['id']
        room_id=workflow['room_id']
        try:
            with connection() as db:
                current=db.execute('SELECT * FROM round_workflows WHERE id=?',(workflow_id,)).fetchone()
                if not current:
                    return
                workflow=dict(current)
                actor_status=workflow_actor_valid(db,workflow)
                room=db.execute('SELECT * FROM rooms WHERE id=?',(room_id,)).fetchone()
                rnd=current_round(db,room,workflow['round_number']) if room else None
            if actor_status is not True:
                update_workflow_state(workflow,'stale',error=str(actor_status))
                await app.state.hub.notify(room_id,'round_workflow_updated')
                return

            if workflow['mode']=='prepare_only':
                result=await generate_ai_judge_questions_shared(
                    room_id,actor_id=workflow['requester_user_id'],workflow=workflow)
                with connection() as db:
                    has_questions=bool(round_question_rows(db,room_id,workflow['round_number']))
                if has_questions:
                    # A valid manual/other-judge question is sufficient to finish
                    # preparation; never force a retry of an unknown provider call.
                    update_workflow_state(workflow,'completed')
                elif result.get('interrupted') or any(x.get('status') in ('interrupted','requesting')
                                                      for x in result.get('results',[])):
                    update_workflow_state(workflow,'waiting_input',
                        waiting_reason='模型请求结果未知；请核对比赛内容后，由房主明确确认是否重试。')
                elif result.get('blocked'):
                    update_workflow_state(workflow,'blocked',error='AI 裁判问题生成被本场请求额度阻止。')
                elif result.get('failed'):
                    update_workflow_state(workflow,'failed',error='AI 裁判问题生成失败；请检查席位状态后恢复。')
                else:
                    update_workflow_state(workflow,'waiting_input',
                        waiting_reason='等待人工裁判问题提交后继续。')
                await app.state.hub.notify(room_id,'round_workflow_updated')
                return

            question_result={'results':[],'failed':[],'blocked':0,'interrupted':0}
            if workflow['include_ai_questions'] and rnd['status']=='draft':
                question_result=await generate_ai_judge_questions_shared(
                    room_id,actor_id=workflow['requester_user_id'],workflow=workflow)
            with connection() as db:
                current=db.execute('SELECT * FROM round_workflows WHERE id=?',(workflow_id,)).fetchone()
                if (not current or current['execution_generation']!=workflow['execution_generation'] or
                        current['worker_token']!=workflow['worker_token']):
                    return
                actor_status=workflow_actor_valid(db,workflow)
                room=db.execute('SELECT * FROM rooms WHERE id=?',(room_id,)).fetchone()
                rnd=current_round(db,room,workflow['round_number']) if room else None
                question_rows=round_question_rows(db,room_id,workflow['round_number'])
                validation=inspect_round_start(db,room) if room and rnd['status']=='draft' else None
            if actor_status is not True:
                update_workflow_state(workflow,'stale',error=str(actor_status))
                await app.state.hub.notify(room_id,'round_workflow_updated')
                return
            if (question_result.get('interrupted') or
                    any(x.get('status') in ('interrupted','requesting') for x in question_result.get('results',[]))) and not question_rows:
                update_workflow_state(workflow,'waiting_input',
                    waiting_reason='模型请求结果未知；请核对比赛内容后，由房主明确确认是否重试。')
                await app.state.hub.notify(room_id,'round_workflow_updated')
                return
            if rnd['status']=='draft' and validation['reason']:
                if not validation['questions']:
                    update_workflow_state(workflow,'waiting_input',
                        waiting_reason='等待人工裁判问题提交后继续。')
                elif validation['participant_count']<2:
                    update_workflow_state(workflow,'stale',error='在场参赛者不足两人，工作流已停止。')
                else:
                    update_workflow_state(workflow,'blocked',error=validation['reason'])
                await app.state.hub.notify(room_id,'round_workflow_updated')
                return
            if rnd['status'] not in ('draft','collecting','revealed'):
                update_workflow_state(workflow,'stale',error='轮次状态已变化，工作流已作废。')
                await app.state.hub.notify(room_id,'round_workflow_updated')
                return
            if rnd['status']=='revealed':
                update_workflow_state(workflow,'completed')
                await app.state.hub.notify(room_id,'round_workflow_updated')
                return

            if rnd['status']=='draft':
                update_workflow_state(workflow,'starting_round',keep_worker=True)
                start_error=None
                name_lock_user_ids=[]
                invite_notifications={}
                with connection(immediate=True) as db:
                    current=db.execute('SELECT * FROM round_workflows WHERE id=?',(workflow_id,)).fetchone()
                    if (not current or current['execution_generation']!=workflow['execution_generation'] or
                            current['worker_token']!=workflow['worker_token']):
                        return
                    actor_status=workflow_actor_valid(db,workflow)
                    if actor_status is not True:
                        start_error=str(actor_status)
                    else:
                        room=db.execute('SELECT * FROM rooms WHERE id=?',(room_id,)).fetchone()
                        rnd=current_round(db,room,workflow['round_number'])
                        validation=inspect_round_start(db,room)
                        if validation['reason']:
                            start_error=validation['reason']
                        else:
                            start_info=start_round_record(db,room,rnd,validation['question'])
                            invite_notifications=start_info.get('cancelled_invite_notifications',{})
                            name_lock_user_ids=room_lock_user_ids(db,room_id)
                            log_event(db,room_id,rnd['number'],'judge_question','独立裁判组','主持人已开启统一作答')
                if start_error:
                    with connection() as db:
                        has_questions=bool(round_question_rows(db,room_id,workflow['round_number']))
                    if not has_questions:
                        update_workflow_state(workflow,'waiting_input',
                            waiting_reason='等待人工裁判问题提交后继续。')
                    else:
                        update_workflow_state(workflow,'blocked',error=start_error)
                    await app.state.hub.notify(room_id,'round_workflow_updated')
                    return
                await app.state.hub.notify(room_id,'judge_question')
                await app.state.hub.notify_accounts(name_lock_user_ids, {'type':'name_lock_updated'})
                if invite_notifications:
                    await notify_room_invite_updates(app.state.hub, invite_notifications)

            update_workflow_state(workflow,'generating_answers',keep_worker=True)
            answer_result=await generate_ai_answers_shared(
                room_id,actor_id=workflow['requester_user_id'],workflow=workflow)
            if (answer_result.get('interrupted') or
                    any(x.get('status') in ('interrupted','requesting') for x in answer_result.get('results',[]))):
                update_workflow_state(workflow,'waiting_input',
                    waiting_reason='模型请求结果未知；请核对比赛内容后，由房主明确确认是否重试。')
            elif answer_result.get('timed_out'):
                update_workflow_state(workflow,'waiting_input',
                    waiting_reason='答题期限已到；请房主结束本轮，工作流不会自动结束或开启下一轮。')
            elif self_deadline_reached(room_id,workflow['round_number']):
                update_workflow_state(workflow,'waiting_input',
                    waiting_reason='答题期限已到；请房主结束本轮，工作流不会自动结束或开启下一轮。')
            elif answer_result.get('blocked'):
                update_workflow_state(workflow,'blocked',error='AI 回答生成被本场请求额度阻止。')
            elif answer_result.get('failed'):
                update_workflow_state(workflow,'failed',error='部分 AI 参赛席回答生成失败；可在席位任务中检查并恢复。')
            else:
                update_workflow_state(workflow,'completed')
            await app.state.hub.notify(room_id,'round_workflow_updated')
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            update_workflow_state(workflow,'failed',error=operation_error_message(exc))
            await app.state.hub.notify(room_id,'round_workflow_updated')

    async def fail_round_workflow(workflow, error):
        update_workflow_state(workflow,'failed',error=operation_error_message(error))
        await app.state.hub.notify(workflow['room_id'],'round_workflow_updated')

    def caller(request, db, mutate=False):
        if mutate:
            require_origin(request.headers)
        u = auth(db, request.cookies.get(COOKIE))
        session_guard = request.headers.get('x-session-guard')
        if session_guard is not None and not hmac.compare_digest(session_guard.encode(), u['csrf'].encode()):
            raise HTTPException(409, '登录会话已变更，请重新确认账号。', headers={'X-Session-Changed':'1'})
        if mutate:
            check_csrf(request, u)
            match = re.match(r'^/api/rooms/(\d+)(?:/|$)', request.url.path)
            if match and ('x-match-number' in request.headers or 'x-round-number' in request.headers):
                room = db.execute('SELECT * FROM rooms WHERE id=?', (int(match[1]),)).fetchone()
                if room:
                    if 'x-match-number' in request.headers:
                        check_match_number(room, request.headers['x-match-number'])
                    if 'x-round-number' in request.headers:
                        check_round_number(room, request.headers['x-round-number'])
            if match:
                room=db.execute('SELECT status FROM rooms WHERE id=?',(int(match[1]),)).fetchone()
                if room and room['status']=='closed' and request.method!='DELETE' and not request.url.path.endswith(('/leave','/restart')):
                    raise HTTPException(409,'房间已关闭，只能查看记录或重新开赛。')
        return u

    def set_session(response, db, user_id):
        token = secrets.token_urlsafe(32)
        csrf = secrets.token_urlsafe(28)
        expires = (datetime.now(timezone.utc)+timedelta(days=DURATION_DAYS)).isoformat(timespec='seconds')
        db.execute('INSERT INTO sessions(token_hash,user_id,csrf,expires_at) VALUES(?,?,?,?)',
                   (hashlib.sha256(token.encode()).hexdigest(),user_id,csrf,expires))
        secure = os.getenv('COOKIE_SECURE', '0') == '1'
        response.set_cookie(COOKIE,token,httponly=True,secure=secure,samesite='lax',max_age=86400*DURATION_DAYS,path='/')

    @app.get('/')
    def home():
        return FileResponse(ROOT/'static'/'index.html')

    @app.get('/api/health')
    def health():
        return {'ok': True}

    @app.get('/api/me')
    def me(request:Request):
        with connection() as db:
            u=caller(request,db)
            rooms = db.execute('''SELECT DISTINCT r.id,r.title,r.status,r.current_round,r.created_at,r.match_number,
                CASE WHEN ?=1 THEN 'admin'
                     WHEN r.owner_id=? THEN 'owner'
                     WHEN EXISTS(SELECT 1 FROM room_judges j WHERE j.room_id=r.id AND j.user_id=? AND j.left_at IS NULL AND j.removed_at IS NULL) THEN 'judge'
                     ELSE 'player' END AS role
                FROM rooms r LEFT JOIN members m ON r.id=m.room_id
                LEFT JOIN room_judges j ON j.room_id=r.id AND j.left_at IS NULL AND j.removed_at IS NULL
                WHERE (m.user_id=? AND m.removed_at IS NULL) OR j.user_id=? OR r.owner_id=? OR ?=1 ORDER BY r.id DESC''',
                (u['is_admin'],u['id'],u['id'],u['id'],u['id'],u['id'],u['is_admin'])).fetchall()
            finished = db.execute('''SELECT id,title,match_number,records_deleted FROM rooms
                WHERE status='finished' AND records_deleted=0 AND (owner_id=? OR ?=1)
                ORDER BY id DESC''',(u['id'],u['is_admin'])).fetchall()
            user_data = dict(u, **name_change_status(db, u['id']))
            return {'user':user_data, 'rooms':[dict(x,can_manage=x['role'] in ('owner','admin')) for x in rooms],
                    'finished_rooms':[dict(x) for x in finished]}

    @app.get('/api/me/models')
    def list_my_model_profiles(request:Request):
        with connection() as db:
            u=caller(request,db)
            rows=db.execute('''SELECT mp.*,u.deleted_at AS owner_deleted_at FROM model_profiles mp
                JOIN users u ON u.id=mp.owner_user_id
                WHERE mp.owner_user_id=? AND mp.ownership_issue IS NULL AND u.deleted_at IS NULL
                ORDER BY mp.id''',(u['id'],)).fetchall()
            return {'models':[model_profile_view(dict(row)) for row in rows],
                    'model_api_enabled':has_valid_credential_key()}

    @app.post('/api/me/models')
    async def create_my_model_profile(body:ModelProfileData,request:Request):
        with connection() as db:
            u=caller(request,db,mutate=True)
        try:
            key=(body.api_key or '').strip()
            if not key:
                raise ModelAPIError('创建模型配置时必须填写 API Key。')
            base=await validate_personal_model_base_url(body.base_url)
            encrypted=encrypt_api_key(key)
        except ModelAPIError as exc:
            raise HTTPException(422,str(exc))
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            now=utcnow()
            cur=db.execute('''INSERT INTO model_profiles(owner_user_id,name,base_url,model,api_key_encrypted,
                temperature,max_tokens,timeout_seconds,created_at,updated_at)
                VALUES(?,?,?,?,?,?,?,?,?,?)''',
                (u['id'],norm_text(body.name,60),base,norm_text(body.model,120),encrypted,
                 body.temperature,body.max_tokens,body.timeout_seconds,now,now))
            profile_id=cur.lastrowid
        return {'ok':True,'id':profile_id}

    @app.put('/api/me/models/{profile_id}')
    async def update_my_model_profile(profile_id:int,body:ModelProfileData,request:Request):
        with connection() as db:
            u=caller(request,db,mutate=True)
            row=db.execute('''SELECT mp.*,u.deleted_at AS owner_deleted_at FROM model_profiles mp
                JOIN users u ON u.id=mp.owner_user_id WHERE mp.id=? AND mp.owner_user_id=?''',
                (profile_id,u['id'])).fetchone()
            if not row or row['ownership_issue']:
                raise HTTPException(404,'模型配置不存在或不属于当前账号。')
            old=dict(row)
            status=model_profile_credential_status(old)
        try:
            base=await validate_personal_model_base_url(body.base_url)
            key=(body.api_key or '').strip()
            if key:
                new_encrypted=encrypt_api_key(key)
            else:
                if status!='ok':
                    raise ModelAPIError('此配置的 API Key 不可用，必须重新填写后才能修复。')
                new_encrypted=None
        except ModelAPIError as exc:
            raise HTTPException(422,str(exc))
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            current=db.execute('''SELECT * FROM model_profiles WHERE id=? AND owner_user_id=?
                AND ownership_issue IS NULL''',(profile_id,u['id'])).fetchone()
            if not current:
                raise HTTPException(404,'模型配置不存在或不属于当前账号。')
            if new_encrypted is None and model_profile_credential_status(dict(current,owner_deleted_at=None))!='ok':
                raise HTTPException(422,'此配置的 API Key 已不可用，必须重新填写后才能修复。')
            encrypted=new_encrypted if new_encrypted is not None else current['api_key_encrypted']
            db.execute('''UPDATE model_profiles SET name=?,base_url=?,model=?,api_key_encrypted=?,
                temperature=?,max_tokens=?,timeout_seconds=?,updated_at=? WHERE id=? AND owner_user_id=?''',
                (norm_text(body.name,60),base,norm_text(body.model,120),encrypted,
                 body.temperature,body.max_tokens,body.timeout_seconds,utcnow(),profile_id,u['id']))
            rooms=[row['room_id'] for row in db.execute('''SELECT room_id FROM ai_players WHERE model_profile_id=?
                UNION SELECT room_id FROM ai_judges WHERE model_profile_id=?''',(profile_id,profile_id))]
        for room_id in set(rooms):
            await app.state.hub.notify(room_id,'model_profile_changed')
        return {'ok':True}

    @app.delete('/api/me/models/{profile_id}')
    async def delete_my_model_profile(profile_id:int,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            if not db.execute('SELECT 1 FROM model_profiles WHERE id=? AND owner_user_id=? AND ownership_issue IS NULL',
                              (profile_id,u['id'])).fetchone():
                raise HTTPException(404,'模型配置不存在或不属于当前账号。')
            rooms=[row['room_id'] for row in db.execute('''SELECT room_id FROM ai_players WHERE model_profile_id=?
                UNION SELECT room_id FROM ai_judges WHERE model_profile_id=?''',(profile_id,profile_id))]
            db.execute('UPDATE ai_players SET model_profile_id=NULL WHERE model_profile_id=?',(profile_id,))
            db.execute('UPDATE ai_judges SET model_profile_id=NULL WHERE model_profile_id=?',(profile_id,))
            db.execute("""DELETE FROM model_operation_tasks
                WHERE purpose='connection_test' AND profile_id=? AND profile_owner_user_id=?""",
                (profile_id,u['id']))
            db.execute('DELETE FROM model_profiles WHERE id=? AND owner_user_id=?',(profile_id,u['id']))
        for room_id in set(rooms):
            await app.state.hub.notify(room_id,'model_profile_changed')
        return {'ok':True,'detached_rooms':len(set(rooms))}

    @app.post('/api/me/models/{profile_id}/test')
    async def test_my_model_profile(profile_id:int,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            profile=require_owned_model_profile(db,profile_id,u['id'])
            operation_id,created,_,replayed=create_model_operation_task(
                db,purpose='connection_test',target_type='model_profile',
                target_key=profile_id,target_label=profile['name'],profile=profile,
                trigger_user_id=u['id'],idempotency_key=request.headers.get('Idempotency-Key'))
            if not created:
                if replayed:
                    return replay_model_operation_result(db,operation_id,profile)
                raise HTTPException(409,'该模型配置已有连接测试正在进行。')
        actor_id=u['id']
        session_hash=hashlib.sha256(request.cookies.get(COOKIE,'').encode()).hexdigest()
        def preflight():
            with connection() as db:
                return (model_actor_session_valid(db,actor_id,session_hash)
                        and model_profile_snapshot_valid(db,profile)
                        and profile['owner_user_id']==actor_id)
        try:
            key=decrypt_api_key(profile['api_key_encrypted'])
            started=time.perf_counter()
            result=await model_call(profile,[
                {'role':'system','content':'You are a connection test. Reply with exactly OK.'},
                {'role':'user','content':'Reply with OK.'}],key,preflight,operation_id=operation_id)
        except ModelCallCancelled:
            raise HTTPException(409,'测试排队期间模型配置或账号状态已变化，请重试。')
        except ModelAPIError as exc:
            await finish_and_notify_model_operation(operation_id,'failed',error=exc)
            raise HTTPException(502,str(exc))
        with connection() as db:
            token_hash=hashlib.sha256(request.cookies.get(COOKIE,'').encode()).hexdigest()
            session=db.execute('''SELECT u.id FROM sessions s JOIN users u ON u.id=s.user_id
                WHERE s.token_hash=? AND s.expires_at>? AND u.deleted_at IS NULL''',
                (token_hash,utcnow())).fetchone()
            valid=bool(session and session['id']==profile['owner_user_id'] and
                model_profile_snapshot_valid(db,profile))
        if not valid:
            await finish_and_notify_model_operation(operation_id,'stale',
                error='测试期间模型配置或账号状态已变化；服务商请求结果未作为有效测试应用。')
            raise HTTPException(409,'测试期间模型配置或账号状态已变化，请重试。')
        await finish_and_notify_model_operation(operation_id,'completed',result_applied=True)
        return {'ok':True,'model':profile['model'],'preview':result['text'][:120],
                'latency_ms':round((time.perf_counter()-started)*1000),'usage':result['usage']}


    @app.get('/api/me/model-operations')
    def list_my_model_operations(request:Request,profile_id:Optional[int]=Query(default=None,ge=1),
                                 purpose:Optional[str]=Query(default=None),
                                 status:Optional[str]=Query(default=None),
                                 limit:int=Query(default=20,ge=1,le=100),
                                 offset:int=Query(default=0,ge=0)):
        allowed_purposes={'connection_test','judge_question','ai_answer','judge_verdict'}
        allowed_states={'queued','requesting','completed','failed','blocked','stale','interrupted'}
        if purpose is not None and purpose not in allowed_purposes:
            raise HTTPException(422,'调用用途筛选值无效。')
        if status is not None and status not in allowed_states:
            raise HTTPException(422,'调用状态筛选值无效。')
        with connection() as db:
            u=caller(request,db)
            clauses=['profile_owner_user_id=?']
            params=[u['id']]
            if profile_id is not None:
                clauses.append('profile_id=?')
                params.append(profile_id)
            if purpose is not None:
                clauses.append('purpose=?')
                params.append(purpose)
            if status is not None:
                clauses.append('state=?')
                params.append(status)
            where=' AND '.join(clauses)
            total=int(db.execute(f'SELECT COUNT(*) FROM model_operation_tasks WHERE {where}',params).fetchone()[0])
            stats=db.execute(f'''SELECT COUNT(*) AS task_attempts,
                SUM(CASE WHEN request_started_at IS NOT NULL THEN 1 ELSE 0 END) AS request_attempts,
                SUM(CASE WHEN request_succeeded=1 THEN 1 ELSE 0 END) AS request_successes,
                SUM(CASE WHEN state='failed' THEN 1 ELSE 0 END) AS failures,
                SUM(CASE WHEN result_applied=1 THEN 1 ELSE 0 END) AS applied_results,
                SUM(CASE WHEN usage_known=1 THEN 1 ELSE 0 END) AS known_usage_records,
                SUM(prompt_tokens) AS prompt_tokens,
                SUM(completion_tokens) AS completion_tokens,
                SUM(total_tokens) AS total_tokens
                FROM model_operation_tasks WHERE {where}''',params).fetchone()
            rows=db.execute(f'''SELECT t.*,r.title AS room_title,
                    u.id AS trigger_user_id,u.display_name AS trigger_name
                FROM model_operation_tasks t
                LEFT JOIN rooms r ON r.id=t.room_id
                LEFT JOIN users u ON u.id=t.trigger_user_id
                WHERE {where} ORDER BY t.id DESC LIMIT ? OFFSET ?''',
                (*params,limit,offset)).fetchall()
            options=db.execute('''SELECT profile_id,profile_name,model_name,MAX(id) AS latest_id
                FROM model_operation_tasks WHERE profile_owner_user_id=?
                GROUP BY profile_id,profile_name,model_name ORDER BY latest_id DESC''',(u['id'],)).fetchall()
            records=[]
            for row in rows:
                item=model_operation_view(row)
                item.update({
                    'profile_id':row['profile_id'],'room_id':row['room_id'],
                    'room_title':row['room_title'],'match_number':row['match_number'],
                    'round_number':row['round_number'],
                    'trigger_uid':user_uid(row['trigger_user_id']) if row['trigger_user_id'] else None,
                    'trigger_name':row['trigger_name'],
                })
                records.append(item)
            known=int(stats['known_usage_records'] or 0)
            summary={
                'task_attempts':int(stats['task_attempts'] or 0),
                'request_attempts':int(stats['request_attempts'] or 0),
                'request_successes':int(stats['request_successes'] or 0),
                'failures':int(stats['failures'] or 0),
                'applied_results':int(stats['applied_results'] or 0),
                'known_usage_records':known,
                'prompt_tokens':stats['prompt_tokens'] if known else None,
                'completion_tokens':stats['completion_tokens'] if known else None,
                'total_tokens':stats['total_tokens'] if known and stats['total_tokens'] is not None else None,
            }
            profile_options=[{'profile_id':row['profile_id'],'profile_name':row['profile_name'],
                              'model_name':row['model_name']} for row in options]
        return {'records':records,'total':total,'limit':limit,'offset':offset,
                'stats':summary,'profile_options':profile_options}

    @app.post('/api/login')
    def login(body:LoginData, request:Request, response:Response):
        require_origin(request.headers)
        if (body.uid is None) == (body.username is None):
            raise HTTPException(422, '请提供 UID 或旧登录名中的一项。')
        login_key = 'uid:' + body.uid.strip().upper() if body.uid is not None else 'legacy:' + body.username.strip().lower()
        identity=(request.client.host if request.client else 'unknown')+':'+login_key
        now=datetime.now(timezone.utc)
        blocked=False
        invalid=False
        with connection(immediate=True) as db:
            attempt=db.execute('SELECT * FROM login_attempts WHERE identity=?',(identity,)).fetchone()
            if attempt:
                first=datetime.fromisoformat(attempt['first_failed_at'])
                if now-first>timedelta(minutes=15):
                    db.execute('DELETE FROM login_attempts WHERE identity=?',(identity,))
                    attempt=None
            if attempt and attempt['failure_count']>=8:
                blocked=True
            else:
                row=lookup_account(db, body.uid, body.username)
                if not row or not verify_password(body.password,row['pw_hash']):
                    invalid=True
                    if attempt:
                        db.execute('UPDATE login_attempts SET failure_count=failure_count+1 WHERE identity=?',(identity,))
                    else:
                        db.execute('INSERT INTO login_attempts(identity,failure_count,first_failed_at) VALUES(?,?,?)',
                                   (identity,1,now.isoformat(timespec='seconds')))
                else:
                    db.execute('DELETE FROM login_attempts WHERE identity=?',(identity,))
                    set_session(response,db,row['id'])
        if blocked:
            raise HTTPException(429,'登录失败次数太多，请 15 分钟后重试。')
        if invalid:
            raise HTTPException(401,'账号或密码错误。')
        return {'ok':True,'uid':user_uid(row['id'])}

    @app.post('/api/register')
    async def register(body:RegisterData, request:Request, response:Response):
        require_origin(request.headers)
        with connection(immediate=True) as db:
            room=None
            if body.code is not None:
                room=db.execute('SELECT * FROM rooms WHERE code=?',(body.code.strip().upper(),)).fetchone()
                if not room:
                    raise HTTPException(404,'邀请码无效。')
                ensure_roster_unlocked(db,room,allow_frozen=True)
            username=norm_text(body.username,40)
            try:
                pw_hash=hash_password(body.password)
            except ValueError as exc:
                raise HTTPException(422,str(exc))
            cur=db.execute('INSERT INTO users(username,display_name,pw_hash,is_admin,created_at) VALUES(?,?,?,?,?)',
                           (username,norm_text(body.display_name,40) if body.display_name is not None else username,pw_hash,0,utcnow()))
            uid=cur.lastrowid
            if room:
                alias=new_alias(db,room['id'])
                db.execute('INSERT INTO members(room_id,user_id,alias,joined_at) VALUES(?,?,?,?)',
                           (room['id'],uid,alias,utcnow()))
                log_event(db,room['id'],1,'joined',alias,'加入比赛')
            set_session(response,db,uid)
        result={'ok':True,'uid':user_uid(uid)}
        if room:
            await app.state.hub.notify(room['id'], 'joined')
            result['room_id']=room['id']
        return result

    @app.put('/api/me/profile')
    async def update_my_profile(body:ProfileNameData,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            lock_status=name_change_status(db,u['id'])
            if lock_status['name_change_locked']:
                raise HTTPException(409,lock_status['name_change_reason'])
            name=norm_text(body.display_name,40)
            db.execute('UPDATE users SET username=?,display_name=? WHERE id=? AND deleted_at IS NULL',(name,name,u['id']))
            row=db.execute('SELECT id,username,display_name,is_admin FROM users WHERE id=?',(u['id'],)).fetchone()
            if u['is_admin']:
                room_ids=[r['id'] for r in db.execute('SELECT id FROM rooms')]
            else:
                room_ids=[r['room_id'] for r in db.execute('''SELECT room_id FROM members WHERE user_id=? AND removed_at IS NULL
                    UNION SELECT room_id FROM room_judges WHERE user_id=? AND left_at IS NULL AND removed_at IS NULL
                    UNION SELECT id AS room_id FROM rooms WHERE owner_id=?''',(u['id'],u['id'],u['id']))]
            result={'ok':True,'user':dict(row,uid=user_uid(row['id']),csrf=u['csrf'],
                                           **name_change_status(db,u['id']))}
        for room_id in room_ids:
            await app.state.hub.notify(room_id,'profile_updated')
        return result


    @app.get('/api/me/recovery')
    def my_recovery_status(request:Request):
        with connection() as db:
            u=caller(request,db)
            row=db.execute('SELECT created_at FROM account_recovery_credentials WHERE user_id=?',
                           (u['id'],)).fetchone()
        return {'has_code':bool(row),'created_at':row['created_at'] if row else None}

    @app.post('/api/me/recovery')
    def generate_my_recovery_code(body:RecoveryCredentialData,request:Request,response:Response):
        with connection() as db:
            u=caller(request,db,mutate=True)
            current=db.execute('SELECT pw_hash FROM users WHERE id=? AND deleted_at IS NULL',
                               (u['id'],)).fetchone()
        uid_key=user_uid(u['id'])
        client_ip=request.client.host if request.client else 'unknown'
        with connection(immediate=True) as db:
            allowed=reserve_recovery_attempt(db,uid_key,client_ip)
        if not allowed:
            raise HTTPException(429,'恢复请求过于频繁，请 15 分钟后重试。')

        password=body.current_password
        if not isinstance(password,str) or not 1<=len(password)<=200:
            with connection(immediate=True) as db:
                record_recovery_failure(db,uid_key,client_ip)
            raise HTTPException(403,'当前密码不正确。')
        if not current or not verify_password(password,current['pw_hash']):
            with connection(immediate=True) as db:
                record_recovery_failure(db,uid_key,client_ip)
            raise HTTPException(403,'当前密码不正确。')

        normalized,display_code=generate_recovery_code()
        digest=recovery_code_digest(u['id'],normalized)
        created_at=utcnow()
        with connection(immediate=True) as db:
            current_user=caller(request,db,mutate=True)
            latest=db.execute('SELECT pw_hash FROM users WHERE id=? AND deleted_at IS NULL',
                              (u['id'],)).fetchone()
            if (current_user['id']!=u['id'] or not latest or
                    not hmac.compare_digest(latest['pw_hash'],current['pw_hash'])):
                raise HTTPException(409,'账号密码或登录会话已变化，请重新验证。')
            db.execute('''INSERT INTO account_recovery_credentials(user_id,digest,created_at,version)
                VALUES(?,?,?,1)
                ON CONFLICT(user_id) DO UPDATE SET digest=excluded.digest,
                    created_at=excluded.created_at,
                    version=account_recovery_credentials.version+1''',
                (u['id'],digest,created_at))
        response.headers['Cache-Control']='no-store'
        return {'ok':True,'recovery_code':display_code,'created_at':created_at}

    @app.delete('/api/me/recovery')
    def revoke_my_recovery_code(body:RecoveryCredentialData,request:Request):
        with connection() as db:
            u=caller(request,db,mutate=True)
            current=db.execute('SELECT pw_hash FROM users WHERE id=? AND deleted_at IS NULL',
                               (u['id'],)).fetchone()
        uid_key=user_uid(u['id'])
        client_ip=request.client.host if request.client else 'unknown'
        with connection(immediate=True) as db:
            allowed=reserve_recovery_attempt(db,uid_key,client_ip)
        if not allowed:
            raise HTTPException(429,'恢复请求过于频繁，请 15 分钟后重试。')

        password=body.current_password
        if not isinstance(password,str) or not 1<=len(password)<=200:
            with connection(immediate=True) as db:
                record_recovery_failure(db,uid_key,client_ip)
            raise HTTPException(403,'当前密码不正确。')
        if not current or not verify_password(password,current['pw_hash']):
            with connection(immediate=True) as db:
                record_recovery_failure(db,uid_key,client_ip)
            raise HTTPException(403,'当前密码不正确。')
        with connection(immediate=True) as db:
            current_user=caller(request,db,mutate=True)
            latest=db.execute('SELECT pw_hash FROM users WHERE id=? AND deleted_at IS NULL',
                              (u['id'],)).fetchone()
            if (current_user['id']!=u['id'] or not latest or
                    not hmac.compare_digest(latest['pw_hash'],current['pw_hash'])):
                raise HTTPException(409,'账号密码或登录会话已变化，请重新验证。')
            removed=db.execute('DELETE FROM account_recovery_credentials WHERE user_id=?',
                               (u['id'],)).rowcount
        return {'ok':True,'revoked':bool(removed)}

    @app.post('/api/account-recovery/reset')
    async def reset_account_password_with_recovery_code(
            body:AccountRecoveryResetData,request:Request,response:Response):
        require_origin(request.headers)
        # Bound UID work before normalization; invalid long values get their own
        # opaque bucket and cannot collide with a real account's UID rate limit.
        uid_raw=body.uid if isinstance(body.uid,str) else ''
        uid_input=uid_raw[:41].strip()
        uid_valid=bool(isinstance(body.uid,str) and len(uid_raw)<=40 and 1<=len(uid_input)<=40)
        uid_key=(uid_input.upper() if uid_valid else
                 'invalid:'+hashlib.sha256(uid_raw[:80].encode('utf-8')).hexdigest())
        client_ip=request.client.host if request.client else 'unknown'
        with connection(immediate=True) as db:
            allowed=reserve_recovery_attempt(db,uid_key,client_ip)
        if not allowed:
            raise HTTPException(429,'恢复请求过于频繁，请 15 分钟后重试。')

        # Count every reset request and every failed recovery attempt. Password
        # validation errors never consume the recovery code, but do count as failures.
        if not isinstance(body.new_password,str) or not isinstance(body.confirm_password,str):
            with connection(immediate=True) as db:
                record_recovery_failure(db,uid_key,client_ip)
            raise HTTPException(422,'新密码长度必须为 8～200 位。')
        if not 8<=len(body.new_password)<=200 or not 8<=len(body.confirm_password)<=200:
            with connection(immediate=True) as db:
                record_recovery_failure(db,uid_key,client_ip)
            raise HTTPException(422,'新密码长度必须为 8～200 位。')
        if body.new_password!=body.confirm_password:
            with connection(immediate=True) as db:
                record_recovery_failure(db,uid_key,client_ip)
            raise HTTPException(422,'两次输入的新密码不一致。')

        if not uid_valid or not isinstance(body.recovery_code,str):
            with connection(immediate=True) as db:
                record_recovery_failure(db,uid_key,client_ip)
            raise HTTPException(400,'恢复信息无效或已失效。')

        normalized=normalize_recovery_code(body.recovery_code)
        with connection() as db:
            user=lookup_account(db,uid=uid_key) if uid_valid else None
            credential=(db.execute(
                'SELECT digest,version FROM account_recovery_credentials WHERE user_id=?',
                (user['id'],)).fetchone() if user else None)
            candidate=normalized or ('0'*64)
            expected=recovery_code_digest(user['id'] if user else 0,candidate)
            stored=credential['digest'] if credential else ('0'*64)
            valid=bool(normalized and user and credential and hmac.compare_digest(expected,stored))
            version=credential['version'] if valid else None

        if not valid:
            with connection(immediate=True) as db:
                record_recovery_failure(db,uid_key,client_ip)
            raise HTTPException(400,'恢复信息无效或已失效。')

        # PBKDF2 is intentionally outside the SQLite write transaction and off the event loop.
        try:
            new_hash=await asyncio.to_thread(hash_password,body.new_password)
        except ValueError:
            raise HTTPException(422,'新密码长度必须为 8～200 位。')

        invalid_after_recheck=False
        target_user_id=None
        clear_current_cookie=False
        with connection(immediate=True) as db:
            latest_user=lookup_account(db,uid=uid_key)
            latest_credential=(db.execute(
                'SELECT digest,version FROM account_recovery_credentials WHERE user_id=?',
                (latest_user['id'],)).fetchone() if latest_user else None)
            latest_digest=(recovery_code_digest(latest_user['id'],normalized)
                           if latest_user and normalized else '')
            still_valid=bool(
                latest_user and latest_credential and normalized and
                latest_credential['version']==version and
                hmac.compare_digest(latest_digest,latest_credential['digest']))
            if not still_valid:
                record_recovery_failure(db,uid_key,client_ip)
                invalid_after_recheck=True
            else:
                target_user_id=latest_user['id']
                token=request.cookies.get(COOKIE,'')
                cookie_session=(db.execute(
                    'SELECT user_id FROM sessions WHERE token_hash=?',
                    (hashlib.sha256(token.encode()).hexdigest(),)).fetchone() if token else None)
                clear_current_cookie=bool(cookie_session and cookie_session['user_id']==target_user_id)
                consumed=db.execute('''DELETE FROM account_recovery_credentials
                    WHERE user_id=? AND version=? AND digest=?''',
                    (target_user_id,version,latest_credential['digest']))
                if consumed.rowcount!=1:
                    record_recovery_failure(db,uid_key,client_ip)
                    invalid_after_recheck=True
                else:
                    db.execute('UPDATE users SET pw_hash=? WHERE id=? AND deleted_at IS NULL',
                               (new_hash,target_user_id))
                    db.execute('DELETE FROM sessions WHERE user_id=?',(target_user_id,))
                    db.execute('DELETE FROM login_attempts WHERE identity LIKE ?',
                               ('%:uid:'+user_uid(target_user_id),))
                    legacy=db.execute('SELECT legacy_username FROM users WHERE id=?',
                                      (target_user_id,)).fetchone()
                    if legacy and legacy['legacy_username']:
                        db.execute('DELETE FROM login_attempts WHERE identity LIKE ?',
                                   ('%:legacy:'+legacy['legacy_username'].lower(),))
        if invalid_after_recheck:
            raise HTTPException(400,'恢复信息无效或已失效。')
        if clear_current_cookie:
            response.delete_cookie(COOKIE,path='/')
        await app.state.hub.revoke_user(target_user_id)
        return {'ok':True,'recovered':True}

    @app.post('/api/me/password')
    async def change_my_password(body:ChangePasswordData,request:Request,response:Response):
        if body.new_password!=body.confirm_password:
            raise HTTPException(422,'两次输入的新密码不一致。')
        try:
            new_hash=hash_password(body.new_password)
        except ValueError as exc:
            raise HTTPException(422,str(exc))
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            row=db.execute('SELECT pw_hash FROM users WHERE id=? AND deleted_at IS NULL',(u['id'],)).fetchone()
            if not row or not verify_password(body.current_password,row['pw_hash']):
                raise HTTPException(403,'当前密码不正确。')
            recovery_code_preserved=bool(db.execute(
                'SELECT 1 FROM account_recovery_credentials WHERE user_id=?',(u['id'],)).fetchone())
            db.execute('UPDATE users SET pw_hash=? WHERE id=? AND deleted_at IS NULL',(new_hash,u['id']))
            db.execute('DELETE FROM sessions WHERE user_id=?',(u['id'],))
            db.execute('DELETE FROM login_attempts WHERE identity LIKE ?',('%:uid:'+user_uid(u['id']),))
            legacy=db.execute('SELECT legacy_username FROM users WHERE id=?',(u['id'],)).fetchone()
            if legacy and legacy['legacy_username']:
                db.execute('DELETE FROM login_attempts WHERE identity LIKE ?',('%:legacy:'+legacy['legacy_username'].lower(),))
        response.delete_cookie(COOKIE,path='/')
        await app.state.hub.revoke_user(u['id'])
        return {'ok':True,'signed_out':True,'recovery_code_preserved':recovery_code_preserved}

    @app.post('/api/logout')
    async def logout(request:Request, response:Response):
        with connection() as db:
            u=caller(request,db,mutate=True)
            tok=request.cookies.get(COOKIE,'')
            db.execute('DELETE FROM sessions WHERE token_hash=?',(hashlib.sha256(tok.encode()).hexdigest(),))
        response.delete_cookie(COOKIE)
        await app.state.hub.revoke_session(tok)
        return {'ok':True}

    @app.post('/api/rooms')
    def create_room(body:RoomData,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            code=secrets.token_hex(5).upper()
            cur=db.execute('''INSERT INTO rooms(
                title,code,judge,created_at,owner_id,public_listing,public_description
            ) VALUES(?,?,?,?,?,?,?)''',
                (norm_text(body.title,80),code,norm_text(body.judge,40),utcnow(),u['id'],
                 1 if body.public_listing else 0,(norm_text(body.public_description,160) if body.public_description.strip() else '')))
            room_id=cur.lastrowid
            db.execute('INSERT INTO rounds(room_id,number,created_at) VALUES(?,?,?)',(room_id,1,utcnow()))
            log_event(db,room_id,1,'created','管理员','创建比赛')
            return {'room_id':room_id, 'code':code}

    @app.get('/api/question-bank')
    def get_question_bank(request:Request, category:Optional[str]=Query(None,max_length=32),
                          q:str=Query('',max_length=80), limit:int=Query(50,ge=1,le=100)):
        with connection() as db:
            caller(request,db)
            try:
                return list_questions(category=category,query=q,limit=limit)
            except ValueError as exc:
                raise HTTPException(422,str(exc))

    @app.get('/api/public/rooms')
    def list_public_rooms(request:Request, limit:int=Query(30,ge=1,le=50),
                          before_id:Optional[int]=Query(None,ge=1), q:str=Query('',max_length=80)):
        with connection() as db:
            user=caller(request,db)
            scan_limit=max(100,limit*10)
            params=[]
            where="r.public_listing=1 AND r.status='open' AND r.match_started_at IS NULL AND r.verdict_locked_at IS NULL AND u.deleted_at IS NULL"
            if before_id is not None:
                where += " AND r.id<?"
                params.append(before_id)
            params.append(scan_limit)
            rows=db.execute(f'''SELECT r.*,u.display_name AS owner_display_name
                FROM rooms r JOIN users u ON u.id=r.owner_id
                WHERE {where} ORDER BY r.id DESC LIMIT ?''',params).fetchall()
            items=[]
            needle=q.strip().casefold()
            for room in rows:
                if needle and needle not in (room['title'] or '').casefold() and needle not in (room['public_description'] or '').casefold():
                    continue
                try:
                    validate_discovery_room(db,room)
                    can_join_player=True
                    try:
                        validate_discovery_join(db,room,user,'player')
                    except HTTPException:
                        can_join_player=False
                    can_join_judge=True
                    try:
                        validate_discovery_join(db,room,user,'judge')
                    except HTTPException:
                        can_join_judge=False
                    if not (can_join_player or can_join_judge):
                        continue
                except HTTPException:
                    continue
                humans,ais,_=aliases(db,room['id'])
                human_judges=int(db.execute(
                    'SELECT COUNT(*) FROM room_judges j JOIN users u ON u.id=j.user_id WHERE j.room_id=? AND j.left_at IS NULL AND j.removed_at IS NULL AND u.deleted_at IS NULL',
                    (room['id'],)).fetchone()[0])
                ai_judges=int(db.execute('SELECT COUNT(*) FROM ai_judges WHERE room_id=? AND removed_at IS NULL',(room['id'],)).fetchone()[0])
                has_model_ai=bool(db.execute('''SELECT 1 FROM ai_players WHERE room_id=? AND removed_at IS NULL AND model_profile_id IS NOT NULL
                    UNION SELECT 1 FROM ai_judges WHERE room_id=? AND removed_at IS NULL AND model_profile_id IS NOT NULL LIMIT 1''',
                    (room['id'],room['id'])).fetchone())
                tags=[]
                if human_judges and not ai_judges: tags.append('纯真人裁判')
                if ai_judges: tags.append('含 AI 裁判')
                if ais: tags.append('含 AI 参赛席')
                if has_model_ai: tags.append('含模型 AI')
                if room['round_duration_seconds']: tags.append(f"限时 {room['round_duration_seconds']}s")
                items.append({
                    'room_id':int(room['id']),
                    'title':room['title'],
                    'public_description':room['public_description'] or '',
                    'owner_display_name':room['owner_display_name'],
                    'created_at':room['created_at'],
                    'player_count':len(humans)+len(ais),
                    'max_players':MAX_PLAYERS,
                    'human_judge_count':human_judges,
                    'ai_judge_count':ai_judges,
                    'max_judges':MAX_JUDGES,
                    'ai_player_count':len(ais),
                    'has_model_ai':has_model_ai,
                    'round_duration_seconds':room['round_duration_seconds'],
                    'tags':tags,
                    'can_join_player':can_join_player,
                    'can_join_judge':can_join_judge,
                })
                if len(items)>limit:
                    break
            next_before_id=None
            if len(items)>limit:
                items=items[:limit]
                next_before_id=items[-1]['room_id']
            elif len(rows)==scan_limit and rows:
                next_before_id=int(rows[-1]['id'])
            return {'rooms':items,'next_before_id':next_before_id,'has_more':bool(next_before_id)}

    @app.post('/api/rooms/{room_id}/join')
    async def join_public_room(room_id:int,body:PublicJoinData,request:Request):
        with connection(immediate=True) as db:
            user=caller(request,db,mutate=True)
            room=db.execute('SELECT * FROM rooms WHERE id=? AND public_listing=1',(room_id,)).fetchone()
            if not room:
                raise HTTPException(404,'公开房间不存在。')
            validate_discovery_join(db,room,user,body.role)
            joined=join_room_seat(db,room,user,body.role,allow_frozen=False,source='public')
        await app.state.hub.notify(room_id,'judge_added' if body.role=='judge' else 'joined')
        return {'ok':True,**joined}

    @app.put('/api/rooms/{room_id}/visibility')
    async def update_room_visibility(room_id:int,body:RoomVisibilityData,request:Request):
        with connection(immediate=True) as db:
            user=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,user)
            if room['status']!='open' or room['match_started_at']:
                raise HTTPException(409,'首轮正式开始后不能修改公开状态。')
            first=db.execute('SELECT * FROM rounds WHERE room_id=? AND number=1',(room_id,)).fetchone()
            if not first or first['status']!='draft' or first['question'] or db.execute(
                'SELECT 1 FROM judge_questions WHERE room_id=? AND round_number=1 LIMIT 1',(room_id,)).fetchone() or db.execute(
                'SELECT 1 FROM ai_judge_questions WHERE room_id=? AND round_number=1 LIMIT 1',(room_id,)).fetchone():
                raise HTTPException(409,'首轮问题已提交，不能修改公开状态。')
            if body.public_listing:
                validate_discovery_room(db,room)
            description=norm_text(body.public_description,160) if body.public_description.strip() else ''
            db.execute('UPDATE rooms SET public_listing=?,public_description=? WHERE id=?',
                       (1 if body.public_listing else 0,description,room_id))
            log_event(db,room_id,1,'visibility_updated','房主','更新公开大厅展示设置')
        await app.state.hub.notify(room_id,'room_updated')
        return {'ok':True,'public_listing':body.public_listing,'public_description':description}

    @app.get('/api/admin/users')
    def list_users(request:Request):
        with connection() as db:
            u=caller(request,db)
            require_admin(u)
            users=db.execute('''SELECT id,username,display_name,is_admin,created_at FROM users
                WHERE deleted_at IS NULL ORDER BY id''').fetchall()
            return {'users':[dict(row,uid=user_uid(row['id'])) for row in users]}

    @app.post('/api/admin/users/{uid}/password')
    async def reset_password(uid:str,body:PasswordResetData,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            require_admin(u)
            target=lookup_account(db,uid=uid)
            if not target:
                raise HTTPException(404,'用户不存在或账号已删除。')
            db.execute('UPDATE users SET pw_hash=? WHERE id=?',(hash_password(body.password),target['id']))
            db.execute('DELETE FROM account_recovery_credentials WHERE user_id=?',(target['id'],))
            db.execute('DELETE FROM sessions WHERE user_id=?',(target['id'],))
            for key in (':uid:'+user_uid(target['id']), ':legacy:'+(target['legacy_username'] or '').lower()):
                db.execute('DELETE FROM login_attempts WHERE substr(identity,-length(?))=?',(key,key))
        await app.state.hub.revoke_user(target['id'])
        for room_id in list(app.state.hub.groups):
            await app.state.hub.notify(room_id,'account_sessions_revoked')
        return {'ok':True,'signed_out':target['id']==u['id']}

    @app.delete('/api/admin/users/{uid}')
    async def delete_account(uid:str,body:ConfirmData,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            require_admin(u)
            target=lookup_account(db,uid=uid)
            if not target:
                raise HTTPException(404,'用户不存在或账号已删除。')
            if target['is_admin'] and db.execute(
                'SELECT COUNT(*) FROM users WHERE is_admin=1 AND deleted_at IS NULL').fetchone()[0]<=1:
                raise HTTPException(409,'至少需要保留一个管理员账号。')
            # 历史署名和外键保留；清除凭据并撤销会话，不再是可使用的账号。
            db.execute('DELETE FROM account_recovery_credentials WHERE user_id=?',(target['id'],))
            db.execute('UPDATE users SET deleted_at=?,pw_hash=?,legacy_username=NULL WHERE id=?',
                       (utcnow(),'',target['id']))
            db.execute('DELETE FROM sessions WHERE user_id=?',(target['id'],))
            deleted_friend_ids=cleanup_deleted_account(db,target['id'])
            active=db.execute("SELECT * FROM rooms WHERE status='open'").fetchall()
            for room in active:
                member=db.execute('''SELECT alias FROM members WHERE room_id=? AND user_id=?
                    AND removed_at IS NULL''',(room['id'],target['id'])).fetchone()
                if member:
                    db.execute('UPDATE members SET removed_at=? WHERE room_id=? AND user_id=?',
                               (utcnow(),room['id'],target['id']))
                    log_event(db,room['id'],room['current_round'],'account_deleted','管理员',
                              f'参赛者 {member["alias"]} 的账号已删除并退赛；历史回答保留')
                    rnd=current_round(db,room)
                    if rnd['status']=='collecting' and is_complete(db,rnd,room['id']):
                        log_event(db,room['id'],rnd['number'],'round_revealed','系统','在场参赛者已全部提交，统一公开')
        await app.state.hub.revoke_user(target['id'])
        await app.state.hub.notify_accounts(deleted_friend_ids, {'type':'social_updated'})
        for room_id in list(app.state.hub.groups):
            app.state.hub.typing.pop(room_id,None)
            await app.state.hub.notify(room_id,'account_deleted')
        return {'ok':True,'signed_out':target['id']==u['id']}

    async def depart_room(room_id, body, request, *, withdraw_only=False):
        if not body.confirm:
            raise HTTPException(422,'请确认退出操作。')
        invite_notifications={}
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room=db.execute('SELECT * FROM rooms WHERE id=?',(room_id,)).fetchone()
            if not room:
                raise HTTPException(404,'房间不存在。')
            check_match_number(room,body.match_number)
            member=db.execute('''SELECT * FROM members WHERE room_id=? AND user_id=?
                AND (removed_at IS NULL OR leave_reason='voluntary')''',(room_id,u['id'])).fetchone()
            judge=db.execute('SELECT * FROM room_judges WHERE room_id=? AND user_id=? AND removed_at IS NULL',(room_id,u['id'])).fetchone()
            manager=can_manage_room(room,u)
            if not (member or judge or manager):
                raise HTTPException(403,'你不属于这个房间。')
            if withdraw_only and not manager:
                raise HTTPException(403,'仅房主或管理员可使用管理台退赛。')
            closed=room['status']=='closed'
            affected=[u['id']]
            # Departing a terminal room never rewrites its roster, ballots or settlement.
            if room['status']=='open':
                now=utcnow()
                if room['owner_id']==u['id'] and not withdraw_only:
                    closed=True
                    affected=room_lock_user_ids(db,room_id)
                    db.execute("UPDATE rooms SET status='closed',closed_at=? WHERE id=?",(now,room_id))
                    invite_notifications=cancel_room_invites(db,room_id,now)
                    db.execute("""UPDATE model_operation_tasks SET state='stale',error_message=?,
                        finished_at=?,updated_at=?,result_applied=0 WHERE room_id=? AND match_number=?
                        AND state IN ('queued','requesting')""",
                        ('房主已关闭房间，旧任务不再应用。',now,now,room_id,room['match_number']))
                    db.execute("""UPDATE round_workflows SET state='cancelled',stage='cancelled',
                        execution_generation=execution_generation+1,worker_token=NULL,
                        waiting_reason=NULL,error_message='房主已关闭房间，工作流已取消。',
                        finished_at=?,updated_at=? WHERE room_id=? AND match_number=?
                        AND state IN ('queued','generating_questions','starting_round','generating_answers',
                                      'waiting_input','blocked','failed')""",
                        (now,now,room_id,room['match_number']))
                    log_event(db,room_id,room['current_round'],'room_closed','房主','关闭房间；保留记录，不结算积分')
                else:
                    if member and member['removed_at'] is None:
                        db.execute("UPDATE members SET removed_at=?,leave_reason='voluntary' WHERE room_id=? AND user_id=?",
                                   (now,room_id,u['id']))
                        log_event(db,room_id,room['current_round'],'member_left',member['alias'],'主动退赛；历史回答保留')
                    if judge and judge['left_at'] is None and not withdraw_only:
                        db.execute('UPDATE room_judges SET left_at=? WHERE room_id=? AND user_id=?',(now,room_id,u['id']))
                        log_event(db,room_id,room['current_round'],'judge_left','裁判','真人裁判退出本场比赛')
                    rnd=current_round(db,room)
                    if rnd['status']=='collecting' and is_complete(db,rnd,room_id):
                        log_event(db,room_id,rnd['number'],'round_revealed','系统','在场参赛者已全部提交，统一公开')
        app.state.hub.typing.pop(room_id,None)
        await app.state.hub.notify(room_id,'room_closed' if closed else 'member_left')
        await app.state.hub.notify_accounts(affected,{'type':'name_lock_updated'})
        if invite_notifications:
            await notify_room_invite_updates(app.state.hub, invite_notifications)
        return {'ok':True,'closed':closed,'match_number':room['match_number']}

    @app.post('/api/rooms/{room_id}/leave')
    async def leave_room(room_id:int,body:MatchActionData,request:Request):
        return await depart_room(room_id,body,request)

    @app.post('/api/rooms/{room_id}/withdraw')
    async def withdraw_from_match(room_id:int,body:MatchActionData,request:Request):
        return await depart_room(room_id,body,request,withdraw_only=True)

    @app.post('/api/join')
    async def join(body:CodeData,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room=db.execute('SELECT * FROM rooms WHERE code=?',(body.code.strip().upper(),)).fetchone()
            if not room:
                raise HTTPException(404,'邀请码无效。')
            joined=join_room_seat(db,room,u,body.role,allow_frozen=True,source='invite_code')
            room_id=room['id']
            role=joined['role']
        await app.state.hub.notify(room_id,'judge_added' if role=='judge' else 'joined')
        if role=='judge':
            return {'room_id':room_id,'role':'judge','label':joined['label']}
        return {'room_id':room_id,'alias':joined['alias']}

    @app.get('/api/rooms/{room_id}')
    def room_info(room_id:int,request:Request):
        with connection() as db:
            u=caller(request,db)
            room,mine=permission(db,room_id,u)
            return public_room(db,room,u,mine)

    @app.get('/api/rooms/{room_id}/chat')
    def list_room_chat(room_id:int,request:Request,match_number:int=Query(...,ge=1)):
        with connection() as db:
            u=caller(request,db)
            room=require_chat_access(db,room_id,u)
            check_match_number(room,match_number)
            if room['status']=='finished':
                return {'match_number':match_number,'messages':[]}
            rows=db.execute('''SELECT id,match_number,sender_uid,sender_name,text,created_at
                FROM chat_messages WHERE room_id=? AND match_number=? ORDER BY id''',
                (room_id,match_number)).fetchall()
            return {'match_number':match_number,'messages':[dict(row) for row in rows]}

    @app.post('/api/rooms/{room_id}/chat')
    async def send_room_chat(room_id:int,body:ChatMessageData,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room=require_chat_access(db,room_id,u)
            check_match_number(room,body.match_number)
            if room['status']!='open':
                raise HTTPException(409,'本场比赛已结束，公共聊天已关闭。')
            message=norm_text(body.text,2000)
            client_id=norm_text(body.client_message_id,128) if body.client_message_id is not None else None
            if client_id is not None:
                existing=db.execute('''SELECT id,match_number,sender_uid,sender_name,text,created_at
                    FROM chat_messages WHERE room_id=? AND match_number=? AND sender_user_id=? AND client_message_id=?''',
                    (room_id,body.match_number,u['id'],client_id)).fetchone()
                if existing:
                    if existing['text']!=message:
                        raise HTTPException(409,'消息请求标识已用于不同的正文。')
                    return {'ok':True,'duplicate':True,'message':dict(existing)}
            created=utcnow()
            cur=db.execute('''INSERT INTO chat_messages(room_id,match_number,sender_user_id,sender_uid,
                sender_name,text,created_at,client_message_id) VALUES(?,?,?,?,?,?,?,?)''',
                (room_id,body.match_number,u['id'],u['uid'],u['display_name'],message,created,client_id))
            payload={'id':cur.lastrowid,'match_number':body.match_number,'sender_uid':u['uid'],
                     'sender_name':u['display_name'],'text':message,'created_at':created}
        await app.state.hub.notify_chat(room_id,payload)
        return {'ok':True,'message':payload}

    @app.post('/api/rooms/{room_id}/models')
    async def create_model_profile(room_id:int,body:ModelProfileData,request:Request):
        # Compatibility adapter: a room manager may create only a profile owned by themselves.
        with connection() as db:
            u=caller(request,db,mutate=True)
            require_room_manager(db,room_id,u)
        try:
            key=(body.api_key or '').strip()
            if not key:
                raise ModelAPIError('创建模型配置时必须填写 API Key。')
            base=await asyncio.to_thread(validate_base_url,body.base_url)
            encrypted=encrypt_api_key(key)
        except ModelAPIError as exc:
            raise HTTPException(422,str(exc))
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            now=utcnow()
            cur=db.execute('''INSERT INTO model_profiles(owner_user_id,legacy_room_id,name,base_url,model,
                api_key_encrypted,temperature,max_tokens,timeout_seconds,created_at,updated_at)
                VALUES(?,?,?,?,?,?,?,?,?,?,?)''',
                (u['id'],None,norm_text(body.name,60),base,norm_text(body.model,120),encrypted,
                 body.temperature,body.max_tokens,body.timeout_seconds,now,now))
            log_event(db,room_id,room['current_round'],'model_profile_created','房主','新增个人模型 API 配置')
            profile_id=cur.lastrowid
        await app.state.hub.notify(room_id,'model_profile_changed')
        return {'ok':True,'id':profile_id}

    @app.put('/api/rooms/{room_id}/models/{profile_id}')
    async def update_model_profile(room_id:int,profile_id:int,body:ModelProfileData,request:Request):
        with connection() as db:
            u=caller(request,db,mutate=True)
            require_room_manager(db,room_id,u)
            old=db.execute('''SELECT mp.*,u.deleted_at AS owner_deleted_at FROM model_profiles mp
                JOIN users u ON u.id=mp.owner_user_id WHERE mp.id=? AND mp.owner_user_id=?''',
                (profile_id,u['id'])).fetchone()
            if not old or old['ownership_issue']:
                raise HTTPException(404,'模型配置不存在或不属于当前账号。')
            status=model_profile_credential_status(dict(old))
        try:
            base=await asyncio.to_thread(validate_base_url,body.base_url)
            key=(body.api_key or '').strip()
            if key:
                new_encrypted=encrypt_api_key(key)
            else:
                if status!='ok':
                    raise ModelAPIError('此配置的 API Key 不可用，必须重新填写后才能修复。')
                new_encrypted=None
        except ModelAPIError as exc:
            raise HTTPException(422,str(exc))
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            current=db.execute('SELECT * FROM model_profiles WHERE id=? AND owner_user_id=? AND ownership_issue IS NULL',
                               (profile_id,u['id'])).fetchone()
            if not current:
                raise HTTPException(404,'模型配置不存在或不属于当前账号。')
            if new_encrypted is None and model_profile_credential_status(dict(current,owner_deleted_at=None))!='ok':
                raise HTTPException(422,'此配置的 API Key 已不可用，必须重新填写后才能修复。')
            encrypted=new_encrypted if new_encrypted is not None else current['api_key_encrypted']
            db.execute('''UPDATE model_profiles SET name=?,base_url=?,model=?,api_key_encrypted=?,
                temperature=?,max_tokens=?,timeout_seconds=?,updated_at=? WHERE id=? AND owner_user_id=?''',
                (norm_text(body.name,60),base,norm_text(body.model,120),encrypted,
                 body.temperature,body.max_tokens,body.timeout_seconds,utcnow(),profile_id,u['id']))
            rooms=[row['room_id'] for row in db.execute('''SELECT room_id FROM ai_players WHERE model_profile_id=?
                UNION SELECT room_id FROM ai_judges WHERE model_profile_id=?''',(profile_id,profile_id))]
            log_event(db,room_id,room['current_round'],'model_profile_updated','房主','更新个人模型 API 配置')
        for affected_room in set(rooms)|{room_id}:
            await app.state.hub.notify(affected_room,'model_profile_changed')
        return {'ok':True}

    @app.delete('/api/rooms/{room_id}/models/{profile_id}')
    async def delete_model_profile(room_id:int,profile_id:int,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            if not db.execute('SELECT 1 FROM model_profiles WHERE id=? AND owner_user_id=? AND ownership_issue IS NULL',
                              (profile_id,u['id'])).fetchone():
                raise HTTPException(404,'模型配置不存在或不属于当前账号。')
            rooms=[row['room_id'] for row in db.execute('''SELECT room_id FROM ai_players WHERE model_profile_id=?
                UNION SELECT room_id FROM ai_judges WHERE model_profile_id=?''',(profile_id,profile_id))]
            db.execute('UPDATE ai_players SET model_profile_id=NULL WHERE model_profile_id=?',(profile_id,))
            db.execute('UPDATE ai_judges SET model_profile_id=NULL WHERE model_profile_id=?',(profile_id,))
            db.execute("""DELETE FROM model_operation_tasks
                WHERE purpose='connection_test' AND profile_id=? AND profile_owner_user_id=?""",
                (profile_id,u['id']))
            db.execute('DELETE FROM model_profiles WHERE id=? AND owner_user_id=?',(profile_id,u['id']))
            log_event(db,room_id,room['current_round'],'model_profile_deleted','房主','删除个人模型配置，关联席位改为手动转录')
        for affected_room in set(rooms)|{room_id}:
            await app.state.hub.notify(affected_room,'model_profile_changed')
        return {'ok':True}

    @app.post('/api/rooms/{room_id}/models/{profile_id}/test')
    async def test_model_profile(room_id:int,profile_id:int,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            require_room_manager(db,room_id,u)
            profile=require_owned_model_profile(db,profile_id,u['id'])
            operation_id,created,_,replayed=create_model_operation_task(
                db,purpose='connection_test',target_type='model_profile',
                target_key=profile_id,target_label=profile['name'],profile=profile,
                trigger_user_id=u['id'],idempotency_key=request.headers.get('Idempotency-Key'))
            if not created:
                if replayed:
                    return replay_model_operation_result(db,operation_id,profile)
                raise HTTPException(409,'该模型配置已有连接测试正在进行。')
        actor_id=u['id']
        session_hash=hashlib.sha256(request.cookies.get(COOKIE,'').encode()).hexdigest()
        def preflight():
            with connection() as db:
                return (model_call_actor_valid(db,room_id,actor_id,session_hash)
                        and model_profile_snapshot_valid(db,profile)
                        and profile['owner_user_id']==actor_id)
        try:
            key=decrypt_api_key(profile['api_key_encrypted'])
            started=time.perf_counter()
            result=await model_call(profile,[
                {'role':'system','content':'You are a connection test. Reply with exactly OK.'},
                {'role':'user','content':'Reply with OK.'}],key,preflight,operation_id=operation_id)
        except ModelCallCancelled:
            raise HTTPException(409,'测试排队期间房间权限、模型配置或账号状态已变化，请重试。')
        except ModelAPIError as exc:
            await finish_and_notify_model_operation(operation_id,'failed',error=exc)
            raise HTTPException(502,str(exc))
        with connection() as db:
            token_hash=hashlib.sha256(request.cookies.get(COOKIE,'').encode()).hexdigest()
            session=db.execute('''SELECT u.id,u.is_admin FROM sessions s JOIN users u ON u.id=s.user_id
                WHERE s.token_hash=? AND s.expires_at>? AND u.deleted_at IS NULL''',
                (token_hash,utcnow())).fetchone()
            current_room=db.execute('SELECT * FROM rooms WHERE id=?',(room_id,)).fetchone()
            valid=bool(session and current_room and can_manage_room(current_room,dict(session)) and
                model_profile_snapshot_valid(db,profile) and
                profile['owner_user_id']==session['id'])
        if not valid:
            await finish_and_notify_model_operation(operation_id,'stale',
                error='测试期间模型配置或账号状态已变化；服务商请求结果未作为有效测试应用。')
            raise HTTPException(409,'测试期间模型配置或账号状态已变化，请重试。')
        await finish_and_notify_model_operation(operation_id,'completed',result_applied=True)
        return {'ok':True,'model':profile['model'],'preview':result['text'][:120],
                'latency_ms':round((time.perf_counter()-started)*1000),'usage':result['usage']}

    @app.delete('/api/rooms/{room_id}')
    async def delete_room(room_id:int,body:MatchActionData,request:Request):
        invite_notifications={}
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            check_match_number(room,body.match_number)
            name_lock_user_ids=room_lock_user_ids(db,room_id)
            # Notify invite participants before the room's cascading delete removes the rows.
            invite_notifications=cancel_room_invites(db,room_id)
            db.execute('DELETE FROM rooms WHERE id=?',(room_id,))
        app.state.hub.typing.pop(room_id,None)
        await app.state.hub.notify(room_id,'room_deleted')
        await app.state.hub.notify_accounts(name_lock_user_ids, {'type':'name_lock_updated'})
        if invite_notifications:
            await notify_room_invite_updates(app.state.hub,invite_notifications)
        return {'ok':True}

    @app.delete('/api/rooms/{room_id}/records')
    async def delete_records(room_id:int,body:MatchActionData,request:Request):
        with connection(immediate=True) as db:
            user=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,user)
            check_match_number(room,body.match_number)
            if room['status']!='finished':
                raise HTTPException(409,'只能删除已经完成比赛的记录。')
            clear_match_records(db,room_id)
            cleared_match=room['match_number']
        app.state.hub.typing.pop(room_id,None)
        await app.state.hub.notify(room_id,'records_deleted')
        await app.state.hub.clear_chat(room_id,cleared_match)
        return {'ok':True}

    @app.post('/api/rooms/{room_id}/restart')
    async def restart_match(room_id:int,body:MatchActionData,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            check_match_number(room,body.match_number)
            if room['status'] not in ('finished','closed'):
                raise HTTPException(409,'必须先完成或关闭当前比赛才能再次开赛。')
            # Must run before clearing the previous match: a retained judge cannot be
            # reactivated while they are still judging another unfinished room.
            check_restart_judge_conflicts(db,room_id,u)
            clear_match_records(db,room_id)
            db.execute('''DELETE FROM members WHERE room_id=? AND (removed_at IS NOT NULL OR
                user_id IN (SELECT id FROM users WHERE deleted_at IS NOT NULL))''',(room_id,))
            db.execute('''DELETE FROM room_judges WHERE room_id=? AND (left_at IS NOT NULL OR removed_at IS NOT NULL OR user_id IN
                (SELECT id FROM users WHERE deleted_at IS NOT NULL))''',(room_id,))
            db.execute('''UPDATE rooms SET status='open',current_round=1,records_deleted=0,
                match_started_at=NULL,closed_at=NULL,match_number=match_number+1 WHERE id=?''',(room_id,))
            db.execute('INSERT INTO rounds(room_id,number,created_at) VALUES(?,?,?)',(room_id,1,utcnow()))
            new_match_number=room['match_number']+1
            log_event(db,room_id,1,'match_restarted','主持人','重新开赛，上一场比赛记录已清空')
        app.state.hub.typing.pop(room_id,None)
        await app.state.hub.notify(room_id,'match_restarted')
        await app.state.hub.clear_chat(room_id,new_match_number)
        return {'ok':True,'match_number':room['match_number']+1}

    @app.post('/api/rooms/{room_id}/judges')
    async def add_judge(room_id:int,body:JudgeAccountData,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            username=norm_text(body.username,40)
            check_judge_registration(db,room,-1)
            try:
                pw_hash=hash_password(body.password)
            except ValueError as exc:
                raise HTTPException(422,str(exc))
            label=norm_text(body.display_name,40)
            cur=db.execute('INSERT INTO users(username,display_name,pw_hash,is_admin,created_at) VALUES(?,?,?,?,?)',
                           (username,label,pw_hash,0,utcnow()))
            db.execute('INSERT INTO room_judges(room_id,user_id,label,created_at) VALUES(?,?,?,?)',
                       (room_id,cur.lastrowid,label,utcnow()))
            uid=user_uid(cur.lastrowid)
            log_event(db,room_id,room['current_round'],'judge_added','管理员','已添加独立裁判')
        await app.state.hub.notify(room_id,'judge_added')
        return {'ok':True,'uid':uid,'username':username,'label':label}

    @app.post('/api/rooms/{room_id}/judges/assign')
    async def assign_judge(room_id:int,body:ExistingJudgeData,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            target=lookup_account(db, body.uid, body.username)
            if not target or target['is_admin']:
                raise HTTPException(404,'用户不存在或不可作为独立裁判。')
            if is_judge(db,room_id,{'id':target['id']}):
                return {'ok':True,'already_joined':True}
            check_judge_registration(db,room,target['id'],viewer=u)
            label=norm_text(body.label,40)
            db.execute('''INSERT INTO room_judges(room_id,user_id,label,created_at) VALUES(?,?,?,?)
                ON CONFLICT(room_id,user_id) DO UPDATE SET left_at=NULL,label=excluded.label''',
                       (room_id,target['id'],label,utcnow()))
            log_event(db,room_id,room['current_round'],'judge_added','管理员','已绑定独立裁判账号')
        await app.state.hub.notify(room_id,'judge_added')
        return {'ok':True}

    @app.get('/api/ai-seat-personas')
    def list_ai_seat_personas():
        return persona_catalog()

    @app.post('/api/rooms/{room_id}/ai-judges')
    async def add_ai_judge(room_id:int,body:AIData,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            check_judge_registration(db,room,-1)
            label=norm_text(body.name,60)
            if body.model_profile_id is not None:
                require_owned_model_profile(db,body.model_profile_id,u['id'])
            cur=db.execute('INSERT INTO ai_judges(room_id,label,model_profile_id,created_at) VALUES(?,?,?,?)',
                           (room_id,label,body.model_profile_id,utcnow()))
            log_event(db,room_id,room['current_round'],'ai_judge_added','管理员','已添加 AI 裁判席')
            jid=cur.lastrowid
        await app.state.hub.notify(room_id,'ai_judge_added')
        return {'ok':True,'id':jid,'label':label}

    @app.put('/api/rooms/{room_id}/ai-judges/{judge_id}/model')
    async def bind_ai_judge_model(room_id:int,judge_id:int,body:ModelBindingData,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            if not db.execute('SELECT 1 FROM ai_judges WHERE room_id=? AND id=? AND removed_at IS NULL',(room_id,judge_id)).fetchone():
                raise HTTPException(404,'AI 裁判席不存在。')
            if body.keep_existing:
                return {'ok':True,'unchanged':True}
            require_persona_editable(db,room)
            if room['status']!='open' or room['verdict_locked_at'] or db.execute(
                'SELECT 1 FROM judge_verdicts WHERE room_id=? LIMIT 1',(room_id,)).fetchone() or db.execute(
                'SELECT 1 FROM ai_judge_verdicts WHERE room_id=? LIMIT 1',(room_id,)).fetchone():
                raise HTTPException(409,'比赛结束或裁判已锁定判断，不能更换模型绑定。')
            if db.execute('SELECT 1 FROM ai_judge_verdicts WHERE room_id=? AND ai_judge_id=?',
                          (room_id,judge_id)).fetchone():
                raise HTTPException(409,'此 AI 裁判已锁定判断，不能更换模型绑定。')
            if body.model_profile_id is not None:
                require_owned_model_profile(db,body.model_profile_id,u['id'])
            db.execute('UPDATE ai_judges SET model_profile_id=? WHERE room_id=? AND id=? AND removed_at IS NULL',
                       (body.model_profile_id,room_id,judge_id))
        await app.state.hub.notify(room_id,'model_profile_changed')
        return {'ok':True}

    @app.post('/api/rooms/{room_id}/ai-judges/questions/generate')
    async def generate_ai_judge_questions(room_id:int,request:Request,
                                          target_judge_id:Optional[int]=Query(default=None,ge=1)):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            if room['status']!='open' or room['verdict_locked_at']:
                raise HTTPException(409,'比赛已结束或裁判判断已锁定，不能生成 AI 裁判问题。')
            active=db.execute("""SELECT 1 FROM round_workflows
                WHERE room_id=? AND match_number=? AND round_number=?
                  AND state IN ('queued','generating_questions','starting_round','generating_answers',
                                'waiting_input','blocked','failed') LIMIT 1""",
                (room_id,room['match_number'],room['current_round'])).fetchone()
            if active:
                raise HTTPException(409,'本轮由服务端工作流管理；请在参赛者管理中查看、恢复或取消工作流。')
        session_hash=hashlib.sha256(request.cookies.get(COOKIE,'').encode()).hexdigest()
        return await generate_ai_judge_questions_shared(
            room_id,actor_id=u['id'],session_hash=session_hash,
            target_judge_id=target_judge_id,
            retry_of=getattr(request.state,'model_operation_retry_of',None),
            idempotency_key=request.headers.get('Idempotency-Key'))
    @app.post('/api/rooms/{room_id}/ai-judges/{judge_id}/questions')
    async def ai_judge_question(room_id:int,judge_id:int,body:TextData,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            if not db.execute('SELECT 1 FROM ai_judges WHERE room_id=? AND id=? AND removed_at IS NULL',
                              (room_id,judge_id)).fetchone():
                raise HTTPException(404,'AI 裁判席不存在。')
            if room['status']!='open' or room['verdict_locked_at']:
                raise HTTPException(409,'比赛已结束。')
            rnd=current_round(db,room)
            if rnd['status']!='draft':
                raise HTTPException(409,'仅可在本轮开启作答前录入 AI 裁判问题。')
            if db.execute('SELECT 1 FROM ai_judge_questions WHERE room_id=? AND round_number=? AND ai_judge_id=?',
                          (room_id,rnd['number'],judge_id)).fetchone():
                raise HTTPException(409,'此 AI 裁判本轮已提交问题。')
            _,_,roster=aliases(db,room_id)
            if len(roster)<2:
                raise HTTPException(409,'至少需要两名参赛者。')
            msg=norm_text(body.text,3000)
            if combined_question_length_with_addition(db,room_id,rnd['number'],msg)>6000:
                raise HTTPException(422,'本轮裁判问题合计不能超过 6000 字，请精简后重新提交。')
            db.execute('INSERT INTO ai_judge_questions(room_id,round_number,ai_judge_id,text,created_at) VALUES(?,?,?,?,?)',
                       (room_id,rnd['number'],judge_id,msg,utcnow()))
            log_event(db,room_id,rnd['number'],'ai_judge_question','管理员','已转录 AI 裁判问题')
            queued_workflows=wake_waiting_workflow(db,room_id,room['match_number'],rnd['number'])
        if queued_workflows:
            app.state.workflow_worker.wake()
        await app.state.hub.notify(room_id,'ai_judge_question')
        return {'ok':True}

    @app.post('/api/rooms/{room_id}/judge-questions')
    async def judge_question(room_id:int,body:TextData,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=permission(db,room_id,u)
            label=require_judge(db,room_id,u)['label']
            if room['status']!='open' or room['verdict_locked_at']:
                raise HTTPException(409,'比赛已结束。')
            rnd=current_round(db,room)
            if rnd['status']!='draft':
                raise HTTPException(409,'仅可在本轮尚未开始作答时提出问题。')
            if db.execute('SELECT 1 FROM judge_questions WHERE room_id=? AND round_number=? AND judge_user_id=?',
                          (room_id,rnd['number'],u['id'])).fetchone():
                raise HTTPException(409,'你已经提交本轮问题；每位裁判每轮限提交一次。')
            _,_,roster=aliases(db,room_id)
            if len(roster)<2:
                raise HTTPException(409,'至少需要两名参赛者。')
            text=norm_text(body.text,3000)
            if combined_question_length_with_addition(db,room_id,rnd['number'],text)>6000:
                raise HTTPException(422,'本轮裁判问题合计不能超过 6000 字，请精简后重新提交。')
            db.execute('INSERT INTO judge_questions(room_id,round_number,judge_user_id,text,created_at) VALUES(?,?,?,?,?)',
                       (room_id,rnd['number'],u['id'],text,utcnow()))
            # 审计日志只记录提交动作，不存入账号信息或答案。
            log_event(db,room_id,rnd['number'],'judge_question_proposed','裁判','已提交本轮问题')
            queued_workflows=wake_waiting_workflow(db,room_id,room['match_number'],rnd['number'])
        if queued_workflows:
            app.state.workflow_worker.wake()
        await app.state.hub.notify(room_id,'judge_question_proposed')
        return {'ok':True}


    @app.put('/api/rooms/{room_id}/model-request-limit')
    async def update_model_request_limit(room_id:int,body:ModelRequestLimitData,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            db.execute('UPDATE rooms SET model_request_limit=? WHERE id=?',(body.limit,room_id))
            attempts=model_request_count(db,room_id,room['match_number'])
        await app.state.hub.notify(room_id,'model_request_limit_changed')
        return {'ok':True,'limit':body.limit,'attempted':attempts,
                'remaining':None if body.limit is None else max(0,body.limit-attempts)}

    @app.put('/api/rooms/{room_id}/round-timer')
    async def update_round_timer(room_id:int,body:RoundTimerData,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            if room['status']!='open' or room['verdict_locked_at']:
                raise HTTPException(409,'比赛已结束，不能修改回合限时。')
            rnd=current_round(db,room)
            db.execute('UPDATE rooms SET round_duration_seconds=? WHERE id=?',
                       (body.seconds,room_id))
            applies_to='current_round' if rnd['status']=='draft' else 'future_rounds'
        await app.state.hub.notify(room_id,'round_timer_changed')
        return {'ok':True,'seconds':body.seconds,'applies_to':applies_to}

    @app.post('/api/rooms/{room_id}/rounds/{number}/finish-timeout')
    async def finish_round_timeout(room_id:int,number:int,body:MatchActionData,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            check_match_number(room,body.match_number)
            if room['status']!='open' or room['verdict_locked_at']:
                raise HTTPException(409,'房间已关闭或比赛已结束，不能修改本轮状态。')
            if number!=room['current_round']:
                raise HTTPException(409,'只能结束当前轮次。')
            rnd=current_round(db,room,number)
            if rnd['timeout_ended_at']:
                return {'ok':True,'already_finished':True,'timeout':True,
                        'revealed':True,'timed_out':timed_out_aliases(db,rnd['id'])}
            if rnd['status']=='revealed':
                return {'ok':True,'already_finished':True,'timeout':False,
                        'revealed':True,'timed_out':timed_out_aliases(db,rnd['id'])}
            if rnd['status']!='collecting':
                raise HTTPException(409,'当前轮次不在收集回答阶段，不能执行超时结束。')
            if not rnd['deadline_at']:
                raise HTTPException(409,'本轮未启用限时，不能提前结束。')
            if not round_deadline_expired(rnd):
                raise HTTPException(409,'答题时间尚未结束。')
            _,_,roster=aliases(db,room_id)
            submitted={row['alias'] for row in db.execute(
                'SELECT alias FROM answers WHERE round_id=?',(rnd['id'],)).fetchall()}
            missing=sorted(set(roster)-submitted)
            ended_at=datetime.now(timezone.utc).isoformat(timespec='milliseconds')
            for alias in missing:
                db.execute('INSERT OR IGNORE INTO round_timeouts(round_id,alias,timed_out_at) VALUES(?,?,?)',
                           (rnd['id'],alias,ended_at))
            db.execute('''UPDATE rounds SET status='revealed',revealed_at=?,timeout_ended_at=?
                WHERE id=? AND status='collecting' ''',(ended_at,ended_at,rnd['id']))
            db.execute('''UPDATE model_operation_tasks SET state='stale',finished_at=?,updated_at=?,
                error_message=?,result_applied=0
                WHERE room_id=? AND match_number=? AND round_number=? AND purpose='ai_answer'
                  AND state IN ('queued','requesting')''',
                (ended_at,ended_at,'本轮已由房主超时结束；迟到的 AI 回答不得写入。',
                 room_id,room['match_number'],number))
            db.execute('''UPDATE round_workflows SET state='stale',stage='stale',
                execution_generation=execution_generation+1,worker_token=NULL,
                waiting_reason=NULL,error_message=?,finished_at=?,updated_at=?
                WHERE room_id=? AND match_number=? AND round_number=?
                  AND state IN ('queued','generating_questions','starting_round','generating_answers',
                                'waiting_input','blocked','failed')''',
                ('本轮已超时结束，旧工作流已作废。',ended_at,ended_at,
                 room_id,room['match_number'],number))
            log_event(db,room_id,number,'round_timeout','管理员',
                      f'房主结束本轮；{len(missing)} 个参赛席超时未提交。')
            timed_out=timed_out_aliases(db,rnd['id'])
        app.state.hub.typing.pop(room_id,None)
        await app.state.hub.notify(room_id,'round_timeout')
        return {'ok':True,'timed_out':timed_out,'revealed':True}

    @app.post('/api/rooms/{room_id}/round-workflows',status_code=202)
    async def enqueue_round_workflow(room_id:int,body:RoundWorkflowData,request:Request):
        key=request.headers.get('Idempotency-Key','').strip()
        if not key or len(key)>128:
            raise HTTPException(422,'必须提供 1～128 字符的 Idempotency-Key。')
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            check_match_number(room,body.match_number)
            existing=db.execute('''SELECT * FROM round_workflows
                WHERE room_id=? AND match_number=? AND round_number=? AND idempotency_key=?''',
                (room_id,body.match_number,body.round_number,key)).fetchone()
            if existing:
                view=workflow_view(existing)
                workflow_id=int(existing['id'])
                created=False
            else:
                rnd=current_round(db,room)
                if body.round_number!=rnd['number']:
                    raise HTTPException(409,'当前轮次已变化，请刷新后重新提交。')
                if rnd['status']!='draft':
                    raise HTTPException(409,'只有 draft 轮次可以创建新的开局工作流。')
                workflow_id,created,_=create_round_workflow(
                    db,room,u,rnd,mode=body.mode,
                    include_ai_questions=body.include_ai_questions,idempotency_key=key)
                row=db.execute('SELECT * FROM round_workflows WHERE id=?',(workflow_id,)).fetchone()
                view=workflow_view(row)
        app.state.workflow_worker.wake()
        await app.state.hub.notify(room_id,'round_workflow_updated')
        return {'ok':True,'created':created,'workflow':view}

    @app.get('/api/rooms/{room_id}/round-workflows/{workflow_id}')
    def get_round_workflow(room_id:int,workflow_id:int,request:Request):
        with connection() as db:
            u=caller(request,db)
            room,_=require_room_manager(db,room_id,u)
            row=db.execute('SELECT * FROM round_workflows WHERE id=? AND room_id=?',
                           (workflow_id,room_id)).fetchone()
            if not row:
                raise HTTPException(404,'比赛工作流不存在。')
            tasks=db.execute('SELECT * FROM model_operation_tasks WHERE workflow_id=? ORDER BY id',
                             (workflow_id,)).fetchall()
            return {'workflow':workflow_view(row),
                    'seat_tasks':[model_operation_view(task) for task in tasks],
                    'server_now':utcnow()}

    @app.post('/api/rooms/{room_id}/round-workflows/{workflow_id}/cancel')
    async def cancel_round_workflow(room_id:int,workflow_id:int,body:ConfirmData,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            row=db.execute('SELECT * FROM round_workflows WHERE id=? AND room_id=?',
                           (workflow_id,room_id)).fetchone()
            if not row:
                raise HTTPException(404,'比赛工作流不存在。')
            if row['state'] in ('completed','cancelled','stale'):
                return {'ok':True,'workflow':workflow_view(row)}
            now=operation_timestamp()
            db.execute("""UPDATE round_workflows SET state='cancelled',stage='cancelled',
                execution_generation=execution_generation+1,worker_token=NULL,
                waiting_reason=NULL,error_message='房主已取消本次准备。',finished_at=?,updated_at=?
                WHERE id=?""",(now,now,workflow_id))
            db.execute("""UPDATE model_operation_tasks SET state='stale',finished_at=?,updated_at=?,
                error_message='比赛工作流已取消；迟到结果不得写入。',result_applied=0
                WHERE workflow_id=? AND state IN ('queued','requesting')""",
                (now,now,workflow_id))
            updated=db.execute('SELECT * FROM round_workflows WHERE id=?',(workflow_id,)).fetchone()
        app.state.workflow_worker.wake()
        await app.state.hub.notify(room_id,'round_workflow_updated')
        return {'ok':True,'workflow':workflow_view(updated)}

    @app.post('/api/rooms/{room_id}/round-workflows/{workflow_id}/resume')
    async def resume_round_workflow(room_id:int,workflow_id:int,body:WorkflowResumeData,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            row=db.execute('SELECT * FROM round_workflows WHERE id=? AND room_id=?',
                           (workflow_id,room_id)).fetchone()
            if not row:
                raise HTTPException(404,'比赛工作流不存在。')
            if row['state'] not in ('waiting_input','blocked','failed'):
                raise HTTPException(409,'当前工作流状态不能手动恢复。')
            if row['state']=='waiting_input' and not (row['waiting_reason'] and '结果未知' in row['waiting_reason']):
                raise HTTPException(409,'当前工作流正在等待人工输入或本轮超时处理；完成对应操作后服务器会自动继续。')
            check_match_number(room,row['match_number'])
            if room['status']!='open' or room['current_round']!=row['round_number']:
                raise HTTPException(409,'房间或轮次已变化，旧工作流不能恢复。')
            interrupted=db.execute("""SELECT COUNT(*) FROM model_operation_tasks
                WHERE workflow_id=? AND state='interrupted' AND request_started_at IS NOT NULL""",
                (workflow_id,)).fetchone()[0]
            if interrupted and not body.confirm_unknown_attempts:
                raise HTTPException(409,'存在结果未知的模型请求。请先核对比赛内容，并明确确认再次请求可能产生费用。')
            if workflow_roster_revision(db,room_id)!=row['roster_revision']:
                raise HTTPException(409,'参赛名单或 AI 席位配置已变化；请取消旧准备并重新入队。')
            now=operation_timestamp()
            db.execute("""UPDATE round_workflows SET state='queued',stage='queued',
                allow_unknown_retry=CASE WHEN ? THEN 1 ELSE allow_unknown_retry END,
                manual_retry_authorized=CASE WHEN ? THEN 1 ELSE manual_retry_authorized END,
                waiting_reason=NULL,error_message=NULL,worker_token=NULL,finished_at=NULL,updated_at=?
                WHERE id=?""",(1 if interrupted and body.confirm_unknown_attempts else 0,
                                  1 if row['state']=='failed' else 0,
                                  now,workflow_id))
            updated=db.execute('SELECT * FROM round_workflows WHERE id=?',(workflow_id,)).fetchone()
        app.state.workflow_worker.wake()
        await app.state.hub.notify(room_id,'round_workflow_updated')
        return {'ok':True,'workflow':workflow_view(updated)}

    @app.post('/api/rooms/{room_id}/start')
    async def start_round(room_id:int,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            if room['status']!='open' or room['verdict_locked_at']:
                raise HTTPException(409,'比赛已结束或裁判判断已锁定。')
            rnd=current_round(db,room)
            active=db.execute("""SELECT * FROM round_workflows
                WHERE room_id=? AND match_number=? AND round_number=?
                  AND state IN ('queued','generating_questions','starting_round','generating_answers',
                                'waiting_input','blocked','failed')
                ORDER BY id DESC LIMIT 1""",
                (room_id,room['match_number'],rnd['number'])).fetchone()
            if active:
                if active['mode']!='prepare_only' or active['state'] not in ('queued','waiting_input','blocked','failed'):
                    raise HTTPException(409,'本轮服务端工作流正在执行；请等待其完成或由房主取消。')
                active_tasks=db.execute("""SELECT 1 FROM model_operation_tasks
                    WHERE workflow_id=? AND state IN ('queued','requesting') LIMIT 1""",
                    (active['id'],)).fetchone()
                if active_tasks:
                    raise HTTPException(409,'AI 裁判问题仍在生成，请等待模型任务结束后再开始。')
                validation=inspect_round_start(db,room)
                if validation['reason']:
                    raise HTTPException(409,validation['reason'])
                now=operation_timestamp()
                db.execute("""UPDATE round_workflows SET state='cancelled',stage='cancelled',
                    execution_generation=execution_generation+1,worker_token=NULL,
                    waiting_reason=NULL,error_message=?,finished_at=?,updated_at=?
                    WHERE id=? AND state IN ('queued','waiting_input','blocked','failed')""",
                    ('房主通过兼容开局接口直接开始本轮；未完成的自动准备已停止。',
                     now,now,active['id']))
            else:
                active_questions=db.execute("""SELECT 1 FROM model_operation_tasks
                    WHERE room_id=? AND match_number=? AND round_number=? AND purpose='judge_question'
                      AND state IN ('queued','requesting') LIMIT 1""",
                    (room_id,room['match_number'],rnd['number'])).fetchone()
                if active_questions:
                    raise HTTPException(409,'AI 裁判问题仍在生成，请等待模型任务结束后再开始。')
                validation=inspect_round_start(db,room)
                if validation['reason']:
                    raise HTTPException(409,validation['reason'])
            start_info=start_round_record(db,room,rnd,validation['question'])
            invite_notifications=start_info.get('cancelled_invite_notifications',{})
            name_lock_user_ids=room_lock_user_ids(db,room_id)
            log_event(db,room_id,rnd['number'],'judge_question','独立裁判组','主持人已开启统一作答')
        await app.state.hub.notify(room_id,'judge_question')
        await app.state.hub.notify_accounts(name_lock_user_ids, {'type':'name_lock_updated'})
        if invite_notifications:
            await notify_room_invite_updates(app.state.hub, invite_notifications)
        return {'ok':True}
    @app.post('/api/rooms/{room_id}/ai')
    async def add_ai(room_id:int,body:AIData,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            if room['status']!='open' or room['verdict_locked_at']:
                raise HTTPException(409,'比赛已结束或裁判判断已锁定，不能添加 AI 参赛位。')
            recovery=needs_roster_recovery(db,room)
            frozen=is_match_persona_frozen(db,room_id,room['match_number'])
            post_start_recovery=bool(room['match_started_at']) and recovery
            if frozen and not post_start_recovery:
                raise HTTPException(409,'首轮准备已冻结；如需补位或修改 AI 席位，请先取消准备并重置配置。')
            if post_start_recovery and body.model_profile_id is not None:
                raise HTTPException(409,'比赛开始后因账号删除补位时，只能添加使用默认人设的手动 AI 席位。')
            ensure_roster_unlocked(db,room,allow_frozen=True,
                                   allow_poststart_recovery=post_start_recovery)
            invalidated_ai_questions=0
            if recovery:
                now=utcnow()
                stale_reason='参赛名单变化；当前轮旧 AI 裁判问题和准备任务已作废，请重新准备。'
                db.execute('''UPDATE round_workflows SET state='stale',stage='stale',
                    execution_generation=execution_generation+1,worker_token=NULL,
                    waiting_reason=NULL,error_message=?,finished_at=?,updated_at=?
                    WHERE room_id=? AND match_number=? AND round_number=?
                    AND state NOT IN ('stale','cancelled')''',
                    (stale_reason,now,now,room_id,room['match_number'],room['current_round']))
                db.execute('''UPDATE model_operation_tasks SET state='stale',error_message=?,
                    finished_at=?,updated_at=?,result_applied=0
                    WHERE room_id=? AND match_number=? AND round_number=?
                    AND purpose='judge_question' AND state NOT IN ('stale','cancelled')''',
                    (stale_reason,now,now,room_id,room['match_number'],room['current_round']))
                invalidated_ai_questions=db.execute(
                    'DELETE FROM ai_judge_questions WHERE room_id=? AND round_number=?',
                    (room_id,room['current_round'])).rowcount
            alias=new_alias(db,room_id)
            if body.model_profile_id is not None:
                require_owned_model_profile(db,body.model_profile_id,u['id'])
            name=norm_text(body.name,60)
            db.execute('INSERT INTO ai_players(room_id,alias,name,model_profile_id) VALUES(?,?,?,?)',
                       (room_id,alias,name,body.model_profile_id))
            if frozen:
                freeze_new_manual_participant_seat(
                    db,room,alias,name,
                    participant_roster_revision=participant_roster_revision(db,room_id))
            elif room['match_started_at']:
                # Legacy in-progress matches may predate persona snapshots.
                freeze_match_personas(db,room,source='roster_recovery',
                    participant_roster_revision=participant_roster_revision(db,room_id))
            log_event(db,room_id,room['current_round'],'ai_joined',alias,
                      '补位 AI 已添加；当前轮旧 AI 裁判问题已作废' if recovery else 'AI 参赛位已添加')
        app.state.workflow_worker.wake()
        await app.state.hub.notify(room_id,'ai_joined')
        return {'alias':alias,'automated':body.model_profile_id is not None,
                'invalidated_ai_questions':invalidated_ai_questions}

    @app.put('/api/rooms/{room_id}/ai/{alias}/model')
    async def bind_ai_player_model(room_id:int,alias:str,body:ModelBindingData,request:Request):
        alias=alias.upper()
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            if not db.execute('SELECT 1 FROM ai_players WHERE room_id=? AND alias=? AND removed_at IS NULL',(room_id,alias)).fetchone():
                raise HTTPException(404,'AI 参赛席不存在。')
            if body.keep_existing:
                return {'ok':True,'unchanged':True}
            require_persona_editable(db,room)
            if room['status']!='open' or room['verdict_locked_at'] or db.execute(
                'SELECT 1 FROM judge_verdicts WHERE room_id=? LIMIT 1',(room_id,)).fetchone() or db.execute(
                'SELECT 1 FROM ai_judge_verdicts WHERE room_id=? LIMIT 1',(room_id,)).fetchone():
                raise HTTPException(409,'比赛结束或裁判已锁定判断，不能更换模型绑定。')
            if body.model_profile_id is not None:
                require_owned_model_profile(db,body.model_profile_id,u['id'])
            db.execute('UPDATE ai_players SET model_profile_id=? WHERE room_id=? AND alias=? AND removed_at IS NULL',
                       (body.model_profile_id,room_id,alias))
        await app.state.hub.notify(room_id,'model_profile_changed')
        return {'ok':True}

    @app.put('/api/rooms/{room_id}/ai-judges/{judge_id}/persona')
    async def update_ai_judge_persona(room_id:int,judge_id:int,body:SeatPersonaData,request:Request):
        try:
            config=normalize_persona_config('judge',preset_id=body.preset_id,
                custom_system_prompt=body.custom_system_prompt,output_length=body.output_length,
                history_rounds=body.history_rounds)
        except ValueError as exc:
            raise HTTPException(422,str(exc))
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            require_persona_editable(db,room)
            cur=db.execute('''UPDATE ai_judges SET persona_preset_id=?,persona_preset_version=?,
                persona_custom_prompt=?,persona_output_length=?,persona_history_rounds=?,
                persona_revision=persona_revision+1 WHERE room_id=? AND id=? AND removed_at IS NULL''',
                (config['preset_id'],config['preset_version'],config['custom_system_prompt'],
                 config['output_length'],config['history_rounds'],room_id,judge_id))
            if cur.rowcount!=1:
                raise HTTPException(404,'AI 裁判席不存在。')
        await app.state.hub.notify(room_id,'seat_persona_changed')
        return {'ok':True}

    @app.put('/api/rooms/{room_id}/ai/{alias}/persona')
    async def update_ai_player_persona(room_id:int,alias:str,body:SeatPersonaData,request:Request):
        alias=alias.upper()
        try:
            config=normalize_persona_config('participant',preset_id=body.preset_id,
                custom_system_prompt=body.custom_system_prompt,output_length=body.output_length,
                history_rounds=body.history_rounds)
        except ValueError as exc:
            raise HTTPException(422,str(exc))
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            require_persona_editable(db,room)
            cur=db.execute('''UPDATE ai_players SET persona_preset_id=?,persona_preset_version=?,
                persona_custom_prompt=?,persona_output_length=?,persona_history_rounds=?,
                persona_revision=persona_revision+1 WHERE room_id=? AND alias=? AND removed_at IS NULL''',
                (config['preset_id'],config['preset_version'],config['custom_system_prompt'],
                 config['output_length'],config['history_rounds'],room_id,alias))
            if cur.rowcount!=1:
                raise HTTPException(404,'AI 参赛席不存在。')
        await app.state.hub.notify(room_id,'seat_persona_changed')
        return {'ok':True}

    @app.post('/api/rooms/{room_id}/personas/reset-preparation')
    async def reset_persona_preparation(room_id:int,body:PersonaResetData,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            rnd=current_round(db,room)
            if (room['status']!='open' or room['verdict_locked_at'] or
                    room['match_started_at'] or room['current_round']!=1 or rnd['status']!='draft'):
                raise HTTPException(409,'只有首轮尚未开始的比赛才能取消准备并编辑人设。')
            workflows=db.execute('''SELECT id FROM round_workflows
                WHERE room_id=? AND match_number=? AND
                (state IN ('queued','generating_questions','starting_round','generating_answers',
                           'waiting_input','blocked','failed') OR
                 (state='completed' AND mode='prepare_only'))''',
                (room_id,room['match_number'])).fetchall()
            if not is_match_persona_frozen(db,room_id,room['match_number']) and not workflows:
                return {'ok':True,'reset':False}
            now=operation_timestamp()
            for row in workflows:
                db.execute("""UPDATE round_workflows SET state='cancelled',stage='cancelled',
                    execution_generation=execution_generation+1,worker_token=NULL,waiting_reason=NULL,
                    error_message='房主取消准备并编辑席位配置。',finished_at=?,updated_at=?
                    WHERE id=?""",(now,now,row['id']))
            # Completed AI questions are deleted below too. Invalidate their task
            # records so the ledger does not claim an applied result and cannot retry
            # against a snapshot that this reset removes.
            db.execute("""UPDATE model_operation_tasks SET state='stale',finished_at=?,updated_at=?,
                error_message='准备已取消；旧模型结果不得写入或重试。',result_applied=0
                WHERE room_id=? AND match_number=? AND round_number=1
                  AND purpose='judge_question' AND state NOT IN ('stale','cancelled')""",
                (now,now,room_id,room['match_number']))
            # AI judge questions are regenerated from the new snapshot; human judge questions remain.
            db.execute('DELETE FROM ai_judge_questions WHERE room_id=? AND round_number=1',(room_id,))
            db.execute('DELETE FROM match_seat_persona_snapshots WHERE room_id=? AND match_number=?',
                       (room_id,room['match_number']))
            db.execute('DELETE FROM match_persona_freezes WHERE room_id=? AND match_number=?',
                       (room_id,room['match_number']))
            db.execute('UPDATE rooms SET match_started_at=NULL WHERE id=? AND match_number=?',
                       (room_id,room['match_number']))
        app.state.workflow_worker.wake()
        await app.state.hub.notify(room_id,'persona_preparation_reset')
        return {'ok':True,'reset':True,'cancelled_workflows':len(workflows)}

    @app.post('/api/rooms/{room_id}/question')
    async def set_question(room_id:int,body:TextData,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            if room['status']!='open':
                raise HTTPException(409,'比赛已经结束。')
            rnd=current_round(db,room)
            if rnd['status']!='draft':
                raise HTTPException(409,'本轮问题已经发布，无法更改。')
            if judge_records(db,room_id):
                raise HTTPException(409,'已启用真人 / AI 独立裁判，请由各裁判出题或由管理员代理 AI 出题。')
            _,_,roster=aliases(db,room_id)
            if len(roster)<2:
                raise HTTPException(409,'至少要有两名参赛者才能开始。')
            question=norm_text(body.text,6000)
            workflow=db.execute('''SELECT * FROM round_workflows
                WHERE room_id=? AND match_number=? AND round_number=?
                  AND state IN ('queued','generating_questions','waiting_input','blocked','failed')
                ORDER BY id DESC LIMIT 1''',(room_id,room['match_number'],rnd['number'])).fetchone()
            if workflow:
                db.execute('UPDATE rounds SET question=? WHERE id=? AND status=\'draft\'',
                           (question,rnd['id']))
                log_event(db,room_id,rnd['number'],'judge_question_proposed',room['judge'],'主持人已录入问题，等待服务端工作流开局')
                queued_workflows=wake_waiting_workflow(db,room_id,room['match_number'],rnd['number'])
                name_lock_user_ids=[]
                queued_for_workflow=True
            else:
                start_info=start_round_record(db,room,rnd,question)
                invite_notifications=start_info.get('cancelled_invite_notifications',{})
                name_lock_user_ids=room_lock_user_ids(db,room_id)
                log_event(db,room_id,rnd['number'],'judge_question',room['judge'],question)
                queued_workflows=[]
                queued_for_workflow=False
        if queued_workflows:
            app.state.workflow_worker.wake()
        await app.state.hub.notify(room_id,'judge_question_proposed' if queued_for_workflow else 'judge_question')
        if name_lock_user_ids:
            await app.state.hub.notify_accounts(name_lock_user_ids, {'type':'name_lock_updated'})
        if not queued_for_workflow and invite_notifications:
            await notify_room_invite_updates(app.state.hub, invite_notifications)
        return {'ok':True,'workflow_pending':queued_for_workflow}

    @app.post('/api/rooms/{room_id}/suggestions')
    async def suggest(room_id:int,body:TextData,request:Request):
        with connection() as db:
            u=caller(request,db,mutate=True)
            require_chat_access(db,room_id,u)
        raise HTTPException(410,'旧版提问建议入口已停用，请使用房间公共聊天。')

    @app.post('/api/rooms/{room_id}/answers')
    async def answer(room_id:int,body:TextData,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,mine=permission(db,room_id,u)
            if not mine:
                raise HTTPException(403,'你没有作为参赛者加入该房间。管理员可先输入房间邀请码加入。')
            if room['status']!='open':
                raise HTTPException(409,'比赛已结束。')
            rnd=current_round(db,room)
            if rnd['status']!='collecting':
                raise HTTPException(409,'本轮目前不能提交回答。')
            if round_deadline_expired(rnd):
                raise HTTPException(409,'本轮答题时间已到，等待房主结束本轮。')
            if db.execute('SELECT 1 FROM answers WHERE round_id=? AND alias=?',(rnd['id'],mine)).fetchone():
                raise HTTPException(409,'本轮已经提交，不能修改回答。')
            ans=norm_text(body.text,12000)
            db.execute('INSERT INTO answers(round_id,alias,text,submitted_at) VALUES(?,?,?,?)',
                       (rnd['id'],mine,ans,utcnow()))
            log_event(db,room_id,rnd['number'],'answer_submitted',mine,'已提交回答（内容暂时隐藏）')
            finished=is_complete(db,rnd,room_id)
            if finished:
                log_event(db,room_id,rnd['number'],'round_revealed','系统','本轮全部回答已公开')
        await app.state.hub.notify(room_id,'round_revealed' if finished else 'answer_submitted')
        return {'ok':True,'revealed':finished}

    @app.post('/api/rooms/{room_id}/ai/{alias}/answer')
    async def ai_answer(room_id:int,alias:str,body:TextData,request:Request):
        alias=alias.upper()
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            if room['status']!='open':
                raise HTTPException(409,'比赛已结束。')
            if not db.execute('SELECT 1 FROM ai_players WHERE room_id=? AND alias=? AND removed_at IS NULL',(room_id,alias)).fetchone():
                raise HTTPException(404,'没有这个 AI 参赛位。')
            rnd=current_round(db,room)
            if rnd['status']!='collecting':
                raise HTTPException(409,'本轮不能录入回答。')
            active=db.execute("""SELECT 1 FROM round_workflows
                WHERE room_id=? AND match_number=? AND round_number=?
                  AND state IN ('queued','generating_questions','starting_round','generating_answers')
                LIMIT 1""",(room_id,room['match_number'],rnd['number'])).fetchone()
            if active:
                raise HTTPException(409,'服务端正在生成本轮 AI 回答，请等待工作流结束或由房主取消。')
            if round_deadline_expired(rnd):
                raise HTTPException(409,'本轮答题时间已到，等待房主结束本轮。')
            if db.execute('SELECT 1 FROM answers WHERE round_id=? AND alias=?',(rnd['id'],alias)).fetchone():
                raise HTTPException(409,'此 AI 已录入本轮回答。')
            ans=norm_text(body.text,12000)
            db.execute('INSERT INTO answers(round_id,alias,text,submitted_at) VALUES(?,?,?,?)',
                       (rnd['id'],alias,ans,utcnow()))
            log_event(db,room_id,rnd['number'],'answer_submitted',alias,'管理员已录入 AI 回答（内容暂时隐藏）')
            finished=is_complete(db,rnd,room_id)
            if finished:
                log_event(db,room_id,rnd['number'],'round_revealed','系统','本轮全部回答已公开')
        await app.state.hub.notify(room_id,'round_revealed' if finished else 'answer_submitted')
        return {'ok':True,'revealed':finished}

    @app.post('/api/rooms/{room_id}/ai/answers/generate')
    async def generate_ai_answers(room_id:int,request:Request,
                                  target_alias:Optional[str]=Query(default=None,min_length=1,max_length=8)):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            if room['status']!='open':
                raise HTTPException(409,'比赛已结束。')
            active=db.execute("""SELECT 1 FROM round_workflows
                WHERE room_id=? AND match_number=? AND round_number=?
                  AND state IN ('queued','generating_questions','starting_round','generating_answers',
                                'waiting_input','blocked','failed') LIMIT 1""",
                (room_id,room['match_number'],room['current_round'])).fetchone()
            if active:
                raise HTTPException(409,'本轮由服务端工作流管理；请在参赛者管理中恢复或取消工作流。')
        session_hash=hashlib.sha256(request.cookies.get(COOKIE,'').encode()).hexdigest()
        return await generate_ai_answers_shared(
            room_id,actor_id=u['id'],session_hash=session_hash,
            target_alias=target_alias,
            retry_of=getattr(request.state,'model_operation_retry_of',None),
            idempotency_key=request.headers.get('Idempotency-Key'))
    @app.put('/api/rooms/{room_id}/ai/{alias}/answer')
    async def revise_ai_answer(room_id:int,alias:str,body:AIAnswerEditData,request:Request):
        alias=alias.upper()
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            if room['status']!='open' or room['revealed_at'] or room['verdict_locked_at']:
                raise HTTPException(409,'比赛已结束或判决已锁定，不能修改 AI 回答。')
            if db.execute('SELECT 1 FROM judge_verdicts WHERE room_id=? LIMIT 1',(room_id,)).fetchone() or db.execute(
                'SELECT 1 FROM ai_judge_verdicts WHERE room_id=? LIMIT 1',(room_id,)).fetchone():
                raise HTTPException(409,'已有裁判锁定判断，不能修改已经展示的回答。')
            if not db.execute('SELECT 1 FROM ai_players WHERE room_id=? AND alias=? AND removed_at IS NULL',(room_id,alias)).fetchone():
                raise HTTPException(404,'AI 参赛位不存在。')
            rnd=current_round(db,room)
            if rnd['status'] not in ('collecting','revealed'):
                raise HTTPException(409,'仅能修改当前轮次的已提交 AI 回答。')
            if rnd['status']=='collecting' and round_deadline_expired(rnd):
                raise HTTPException(409,'本轮答题时间已到，不能再修改回答。')
            old=db.execute('SELECT text FROM answers WHERE round_id=? AND alias=?',(rnd['id'],alias)).fetchone()
            if not old:
                raise HTTPException(409,'该 AI 本轮尚未提交回复。')
            text=norm_text(body.text,12000)
            if text==old['text']:
                return {'ok':True,'changed':False}
            now=utcnow()
            db.execute('INSERT INTO ai_answer_revisions(room_id,round_number,alias,previous_text,replacement_text,changed_at) VALUES(?,?,?,?,?,?)',
                       (room_id,rnd['number'],alias,old['text'],text,now))
            db.execute('UPDATE answers SET text=?, edited_at=? WHERE round_id=? AND alias=?',
                       (text,now,rnd['id'],alias))
            log_event(db,room_id,rnd['number'],'ai_answer_revised','管理员',f'修订了 AI 参赛者 {alias} 的回答（有历史版本存档）')
        await app.state.hub.notify(room_id,'ai_answer_revised')
        return {'ok':True,'changed':True}

    @app.post('/api/rooms/{room_id}/members/{user_id}/remove')
    async def remove_member(room_id:int,user_id:int,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            require_seat_removal_allowed(db,room,target_type='human_player')
            member=db.execute('SELECT alias FROM members WHERE room_id=? AND user_id=? AND removed_at IS NULL',
                              (room_id,user_id)).fetchone()
            if not member:
                raise HTTPException(404,'此用户并非当前房间的参赛者。')
            if user_id==u['id']:
                raise HTTPException(409,'请使用退赛入口退出自己的参赛席。')
            _,_,roster=aliases(db,room_id)
            if room['match_started_at'] and len(roster)<=2:
                raise HTTPException(409,'开赛后移除仍须保留至少两名参赛者。')
            db.execute('UPDATE members SET removed_at=? WHERE room_id=? AND user_id=?',
                       (utcnow(),room_id,user_id))
            log_event(db,room_id,room['current_round'],'member_removed','管理员',f'移除参赛者 {member["alias"]}；历史回答保留')
            rnd=current_round(db,room)
            finished=False
            if rnd['status']=='collecting':
                finished=is_complete(db,rnd,room_id)
                if finished:
                    log_event(db,room_id,rnd['number'],'round_revealed','系统','当前在场参赛者已全部提交，统一公开')
        app.state.workflow_worker.wake()
        await app.state.hub.notify(room_id,'round_revealed' if finished else 'member_removed')
        await app.state.hub.notify_accounts([user_id], {'type':'name_lock_updated'})
        return {'ok':True,'revealed':finished}

    @app.post('/api/rooms/{room_id}/judges/{user_id}/remove')
    async def remove_human_judge(room_id:int,user_id:int,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            require_seat_removal_allowed(db,room,target_type='human_judge')
            judge=db.execute('SELECT label FROM room_judges WHERE room_id=? AND user_id=? AND left_at IS NULL AND removed_at IS NULL',
                             (room_id,user_id)).fetchone()
            if not judge:
                raise HTTPException(404,'此用户不是当前房间的真人裁判。')
            now=utcnow()
            db.execute('UPDATE room_judges SET left_at=?,removed_at=? WHERE room_id=? AND user_id=? AND left_at IS NULL AND removed_at IS NULL',
                       (now,now,room_id,user_id))
            log_event(db,room_id,room['current_round'],'judge_removed','房间管理者',
                      f'移除真人裁判 {judge["label"]}；历史问题和记录保留')
        await app.state.hub.notify(room_id,'judge_removed')
        await app.state.hub.notify_accounts([user_id],{'type':'name_lock_updated'})
        return {'ok':True}

    @app.post('/api/rooms/{room_id}/ai-judges/{judge_id}/remove')
    async def remove_ai_judge(room_id:int,judge_id:int,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            require_seat_removal_allowed(db,room,target_type='ai_judge',target_key=judge_id,ai_seat=True)
            judge=db.execute('SELECT label FROM ai_judges WHERE room_id=? AND id=? AND removed_at IS NULL',
                             (room_id,judge_id)).fetchone()
            if not judge:
                raise HTTPException(404,'AI 裁判席不存在或已经移除。')
            db.execute('UPDATE ai_judges SET removed_at=? WHERE room_id=? AND id=? AND removed_at IS NULL',
                       (utcnow(),room_id,judge_id))
            log_event(db,room_id,room['current_round'],'ai_judge_removed','房间管理者',
                      f'移除 AI 裁判席 {judge["label"]}；历史问题和记录保留')
        await app.state.hub.notify(room_id,'ai_judge_removed')
        return {'ok':True}

    @app.post('/api/rooms/{room_id}/ai/{alias}/remove')
    async def remove_ai_participant(room_id:int,alias:str,request:Request):
        alias=alias.upper()
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            require_seat_removal_allowed(db,room,target_type='ai_player',target_key=alias,ai_seat=True)
            seat=db.execute('SELECT name FROM ai_players WHERE room_id=? AND alias=? AND removed_at IS NULL',
                            (room_id,alias)).fetchone()
            if not seat:
                raise HTTPException(404,'AI 参赛席不存在或已经移除。')
            _,_,roster=aliases(db,room_id)
            if room['match_started_at'] and len(roster)<=2:
                raise HTTPException(409,'开赛后移除仍须保留至少两名参赛者。')
            db.execute('UPDATE ai_players SET removed_at=? WHERE room_id=? AND alias=? AND removed_at IS NULL',
                       (utcnow(),room_id,alias))
            log_event(db,room_id,room['current_round'],'ai_participant_removed','房间管理者',
                      f'移除 AI 参赛席 {alias} · {seat["name"]}；历史回答保留')
            rnd=current_round(db,room)
            finished=False
            if rnd['status']=='collecting':
                finished=is_complete(db,rnd,room_id)
                if finished:
                    log_event(db,room_id,rnd['number'],'round_revealed','系统','当前在场参赛者已全部提交，统一公开')
        app.state.workflow_worker.wake()
        await app.state.hub.notify(room_id,'round_revealed' if finished else 'ai_participant_removed')
        return {'ok':True,'revealed':finished}

    @app.post('/api/rooms/{room_id}/next')
    async def next_round(room_id:int,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            if len(aliases(db,room_id)[2])<2:
                raise HTTPException(409,'在场参赛者不足两人，请结束本场后重新开赛。')
            if room['status']!='open' or room['verdict_locked_at'] or db.execute(
                'SELECT 1 FROM judge_verdicts WHERE room_id=? LIMIT 1',(room_id,)).fetchone() or db.execute(
                'SELECT 1 FROM ai_judge_verdicts WHERE room_id=? LIMIT 1',(room_id,)).fetchone():
                raise HTTPException(409,'比赛已结束或已有裁判锁定最终判断，不能再开启新轮次。')
            rnd=current_round(db,room)
            if rnd['status']!='revealed':
                raise HTTPException(409,'必须先完成本轮全部回答。')
            if rnd['number']>=MAX_ROUNDS:
                raise HTTPException(409,'轮次数量已达上限。')
            next_num=rnd['number']+1
            db.execute('INSERT INTO rounds(room_id,number,created_at) VALUES(?,?,?)',
                       (room_id,next_num,utcnow()))
            db.execute('UPDATE rooms SET current_round=? WHERE id=?',(next_num,room_id))
            next_round_row=current_round(db,room,next_num)
            has_model_ai_judge=db.execute('''SELECT 1 FROM ai_judges
                WHERE room_id=? AND removed_at IS NULL AND model_profile_id IS NOT NULL LIMIT 1''',(room_id,)).fetchone()
            workflow_id=None
            if has_model_ai_judge:
                workflow_id,_,_=create_round_workflow(
                    db,room,u,next_round_row,mode='prepare_only',include_ai_questions=True,
                    idempotency_key=f'prepare:{room["match_number"]}:{next_num}')
            log_event(db,room_id,next_num,'new_round','管理员','进入下一轮')
        app.state.hub.typing.pop(room_id,None)
        if workflow_id is not None:
            app.state.workflow_worker.wake()
        await app.state.hub.notify(room_id,'new_round')
        return {'number':next_num,'workflow_id':workflow_id}

    @app.get('/api/rooms/{room_id}/rounds/{number}/log')
    def download_log(room_id:int,number:int,request:Request):
        with connection() as db:
            u=caller(request,db)
            room,mine=permission(db,room_id,u)
            current_round(db,room,number)
            content=round_markdown(db,room,number,u,mine)
        return PlainTextResponse(content,media_type='text/markdown; charset=utf-8',headers={
            'Content-Disposition':f'attachment; filename="room-{room_id}-round-{number}.md"',
            'Cache-Control':'no-store'})

    @app.get('/api/rooms/{room_id}/log')
    def full_match_log(room_id:int,request:Request):
        with connection() as db:
            u=caller(request,db)
            room,mine=permission(db,room_id,u)
            if room['status'] not in ('finished','closed'):
                raise HTTPException(409,'比赛尚未结束或关闭，不能下载整场日志。')
            if room['records_deleted']:
                raise HTTPException(409,'这场比赛的记录已被清除。')
            data=public_room(db,room,u,mine)
            lines=[f'# {room["title"]} · 整场比赛 Log', '',
                   f'轮次：{room["current_round"]} · {"关闭时间" if room["status"]=="closed" else "结束时间"}：{room["closed_at"] or room["revealed_at"]}',
                   '']
            for num in range(1,room['current_round']+1):
                lines.append(round_markdown(db,room,num,u,mine))
            if data['is_judge']:
                lines.extend(['## 我的独立裁判判决', ''])
                verdict=data['my_verdict']
                if verdict:
                    lines.extend([f'{a}：{v}' for a,v in sorted(verdict['predictions'].items())])
                    lines += ['',f'判断依据：{verdict.get("evidence", "")}', '']
                lines.append('本文件仅为匿名裁判私人记录，不含真人昵称及其他裁判判决。')
            else:
                lines += ['## 最终裁判判决', '']
                for v in data['verdicts']:
                    lines += [f'### {v["judge"]}',
                        *[f'- {a}: {guess}' for a,guess in sorted(v.get('predictions',{}).items())],
                        f'- 判断依据：{v.get("evidence", "")}',
                        f'- 置信度：{v.get("confidence", "?")}', '']
            content='\n'.join(lines)+'\n'
        return PlainTextResponse(content,media_type='text/markdown; charset=utf-8',headers={
            'Content-Disposition':f'attachment; filename="room-{room_id}-full-log.md"',
            'Cache-Control':'no-store'})

    @app.post('/api/rooms/{room_id}/packets')
    async def create_packet(room_id:int,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            if room['revealed_at']:
                raise HTTPException(409,'已揭晓，不能再制作匿名裁判包。')
            rnd=current_round(db,room)
            last=rnd['number'] if rnd['status']=='revealed' else rnd['number']-1
            if last<1:
                raise HTTPException(409,'目前尚无完成的轮次。')
            packet=judge_packet(db,room,last)
            previous=db.execute('SELECT COALESCE(MAX(version),0) AS n FROM packets WHERE room_id=? AND through_round=?',
                                (room_id,last)).fetchone()['n']
            checksum=hashlib.sha256(packet.encode()).hexdigest()
            cur=db.execute('INSERT INTO packets(room_id,through_round,version,content,sha256,created_at) VALUES(?,?,?,?,?,?)',
                           (room_id,last,previous+1,packet,checksum,utcnow()))
            pid=cur.lastrowid
            log_event(db,room_id,last,'packet_created','管理员',f'已制作裁判包 v{previous+1}，SHA256 {checksum[:12]}')
        await app.state.hub.notify(room_id,'packet_created')
        return {'packet_id':pid,'version':previous+1,'through_round':last,'sha256':checksum}

    @app.get('/api/rooms/{room_id}/packets/{packet_id}')
    def packet_text(room_id:int,packet_id:int,request:Request):
        with connection() as db:
            u=caller(request,db)
            require_room_manager(db,room_id,u)
            r=db.execute('SELECT * FROM packets WHERE id=? AND room_id=?',(packet_id,room_id)).fetchone()
            if not r:
                raise HTTPException(404,'没有这个裁判包。')
            if hashlib.sha256(r['content'].encode()).hexdigest()!=r['sha256']:
                raise HTTPException(500,'快照校验失败。')
            return {'id':r['id'],'content':r['content'],'sha256':r['sha256'],
                    'through_round':r['through_round'],'version':r['version'],'sent_at':r['sent_at']}

    @app.post('/api/rooms/{room_id}/packets/{packet_id}/sent')
    async def mark_sent(room_id:int,packet_id:int,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            if room['revealed_at']:
                raise HTTPException(409,'已揭晓。')
            r=db.execute('SELECT * FROM packets WHERE id=? AND room_id=?',(packet_id,room_id)).fetchone()
            if not r:
                raise HTTPException(404,'裁判包不存在。')
            db.execute('UPDATE packets SET sent_at=? WHERE id=?',(utcnow(),packet_id))
            log_event(db,room_id,r['through_round'],'packet_sent','管理员',f'确认已手动发送裁判包 v{r["version"]}')
        await app.state.hub.notify(room_id,'packet_sent')
        return {'ok':True}

    @app.post('/api/rooms/{room_id}/verdict')
    async def lock_verdict(room_id:int,body:VerdictData,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            if room['status']!='open' or room['verdict_locked_at']:
                raise HTTPException(409,'裁判结论已锁定或比赛已结束。')
            if judge_records(db,room_id):
                raise HTTPException(409,'本房间启用了独立裁判，请由裁判本人登录后锁定判断。')
            _,_,roster=aliases(db,room_id)
            if set(body.predictions)!=set(roster) or not all(v in ('Human','AI') for v in body.predictions.values()):
                raise HTTPException(422,'需要为全部参赛者选择人类 / AI。')
            rows=db.execute('SELECT status FROM rounds WHERE room_id=?',(room_id,)).fetchall()
            if not rows or any(r['status']!='revealed' for r in rows):
                raise HTTPException(409,'所有已创建的轮次必须结束后才能锁定结论。')
            payload=body.model_dump()
            payload['locked_at']=utcnow()
            db.execute('UPDATE rooms SET verdict_json=?,verdict_locked_at=? WHERE id=?',
                       (json.dumps(payload,ensure_ascii=False),utcnow(),room_id))
            log_event(db,room_id,room['current_round'],'verdict_locked','管理员','裁判结论已锁定（揭晓前保密）')
        await app.state.hub.notify(room_id,'verdict_locked')
        return {'ok':True}

    @app.post('/api/rooms/{room_id}/judge-verdict')
    async def lock_judge_verdict(room_id:int,body:VerdictData,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=permission(db,room_id,u)
            require_judge(db,room_id,u)
            if room['status']!='open' or room['verdict_locked_at']:
                raise HTTPException(409,'比赛已结束或历史判决已锁定。')
            if db.execute('SELECT 1 FROM judge_verdicts WHERE room_id=? AND judge_user_id=?',
                          (room_id,u['id'])).fetchone():
                raise HTTPException(409,'你的裁判结论已锁定，不能修改。')
            _,_,roster=aliases(db,room_id)
            if set(body.predictions)!=set(roster) or not all(
                v in ('Human','AI') for v in body.predictions.values()):
                raise HTTPException(422,'必须给每个匿名代号选择 Human 或 AI。')
            rounds=db.execute('SELECT status FROM rounds WHERE room_id=?',(room_id,)).fetchall()
            if not rounds or any(r['status']!='revealed' for r in rounds):
                raise HTTPException(409,'所有已创建轮次必须统一揭晓后才能锁定结论。')
            payload=body.model_dump()
            payload['locked_at']=utcnow()
            db.execute('INSERT INTO judge_verdicts(room_id,judge_user_id,verdict_json,locked_at) VALUES(?,?,?,?)',
                       (room_id,u['id'],json.dumps(payload,ensure_ascii=False),utcnow()))
            log_event(db,room_id,room['current_round'],'judge_verdict_locked','裁判','独立裁判已锁定判断（不包含判决内容）')
        await app.state.hub.notify(room_id,'judge_verdict_locked')
        return {'ok':True}

    @app.post('/api/rooms/{room_id}/ai-judges/verdicts/generate')
    async def generate_ai_judge_verdicts(room_id:int,request:Request,
                                         target_judge_id:Optional[int]=Query(default=None,ge=1)):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            if room['status']!='open' or room['verdict_locked_at']:
                raise HTTPException(409,'比赛已结束或总判决已锁定。')
            rounds=db.execute('SELECT status FROM rounds WHERE room_id=? ORDER BY number',(room_id,)).fetchall()
            if not rounds or any(r['status']!='revealed' for r in rounds):
                raise HTTPException(409,'所有轮次都完成后，AI 裁判才能做出最终判断。')
            # Matches already in progress when persona snapshots were introduced
            # have no historical snapshot. Freeze their current settings once,
            # before the first post-upgrade AI verdict request.
            if not is_match_persona_frozen(db,room_id,room['match_number']):
                freeze_match_personas(db,room,source='legacy_verdict_generation',
                    participant_roster_revision=participant_roster_revision(db,room_id))
            roster=aliases(db,room_id)[2]
            packet=anonymous_match_packet(db,room_id)
            evidence_revision=hashlib.sha256(packet.encode('utf-8')).hexdigest()
            rows=db.execute('''SELECT j.id AS judge_id,j.label,mp.* FROM ai_judges j
                JOIN model_profiles mp ON mp.id=j.model_profile_id AND mp.ownership_issue IS NULL
                JOIN users profile_owner ON profile_owner.id=mp.owner_user_id AND profile_owner.deleted_at IS NULL
                LEFT JOIN ai_judge_verdicts v ON v.room_id=j.room_id AND v.ai_judge_id=j.id
                WHERE j.room_id=? AND j.removed_at IS NULL AND v.ai_judge_id IS NULL ORDER BY j.id''',(room_id,)).fetchall()
            if target_judge_id is not None:
                rows=[row for row in rows if row['judge_id']==target_judge_id]
            match_number=room['match_number']
            actor_id=u['id']
            session_hash=hashlib.sha256(request.cookies.get(COOKIE,'').encode()).hexdigest()
            results=[]
            profiles=[]
            for raw in rows:
                profile=dict(raw)
                snapshot=match_seat_persona_snapshot(db,room_id,match_number,'judge',profile['judge_id'])
                if is_match_persona_frozen(db,room_id,match_number) and not snapshot:
                    results.append({'judge_id':profile['judge_id'],'status':'skipped','reason':'本场冻结的人设快照缺失；为避免读取可变配置，已停止调用。'})
                    continue
                persona=json.loads(snapshot['config_json']) if snapshot else persona_config_from_row(profile,'judge')
                if snapshot:
                    frozen_profile=load_frozen_model_profile(db,snapshot)
                    if not frozen_profile:
                        results.append({'judge_id':profile['judge_id'],'status':'skipped',
                            'reason':'本场冻结的模型配置或所属账号已不可用；请修复凭据后重试。'})
                        continue
                    frozen_profile.update({key:profile[key] for key in ('judge_id','label') if key in profile})
                    profile=frozen_profile
                profile['_persona']=persona
                profiles.append(profile)
        retry_of=getattr(request.state,'model_operation_retry_of',None)
        queued_profiles=[]
        with connection(immediate=True) as task_db:
            for profile in profiles:
                operation_id,created,active_state,replayed=create_model_operation_task(
                    task_db,purpose='judge_verdict',target_type='ai_judge',
                    target_key=profile['judge_id'],target_label=profile['label'],
                    profile=profile,trigger_user_id=actor_id,room_id=room_id,
                    match_number=match_number,round_number=room['current_round'],
                    context_revision=evidence_revision,retry_of=retry_of,
                    idempotency_key=request.headers.get('Idempotency-Key'))
                if created:
                    profile['_operation_id']=operation_id
                    queued_profiles.append(profile)
                else:
                    task=task_db.execute('SELECT state,error_message,result_applied FROM model_operation_tasks WHERE id=?',
                                         (operation_id,)).fetchone()
                    current_state=task['state'] if task else active_state
                    error=(task['error_message'] if task else None) or '该席位已有进行中的模型任务。'
                    if replayed and current_state=='failed':
                        results.append({'judge_id':profile['judge_id'],'status':'failed','error':error,'replayed':True})
                    elif replayed and current_state=='completed' and task and task['result_applied']:
                        results.append({'judge_id':profile['judge_id'],'status':'generated','replayed':True})
                    else:
                        results.append({'judge_id':profile['judge_id'],'status':current_state,
                                        'reason':error,**({'replayed':True} if replayed else {})})
        profiles=queued_profiles
        if profiles:
            await app.state.hub.notify(room_id,'model_operation_updated')
        if not profiles:
            return {'generated':0,'skipped':sum(x['status']=='skipped' for x in results),
                    'blocked':sum(x['status']=='blocked' for x in results),
                    'failed':[],'results':results}

        async def generate_one(profile):
            judge_id=profile['judge_id']
            operation_id=profile['_operation_id']
            try:
                key=decrypt_api_key(profile['api_key_encrypted'])
                def preflight():
                    with connection() as db:
                        current=db.execute('SELECT * FROM rooms WHERE id=?',(room_id,)).fetchone()
                        if not current or current['match_number']!=match_number or current['status']!='open':
                            return False
                        if not model_call_actor_valid(db,room_id,actor_id,session_hash) or not model_profile_snapshot_valid(db,profile):
                            return False
                        binding=db.execute('SELECT model_profile_id FROM ai_judges WHERE room_id=? AND id=? AND removed_at IS NULL',
                                           (room_id,judge_id)).fetchone()
                        if not binding or binding['model_profile_id']!=profile['id']:
                            return False
                        states=db.execute('SELECT status FROM rounds WHERE room_id=?',(room_id,)).fetchall()
                        if not states or any(x['status']!='revealed' for x in states):
                            return False
                        if db.execute('SELECT 1 FROM ai_judge_verdicts WHERE room_id=? AND ai_judge_id=?',
                                      (room_id,judge_id)).fetchone():
                            return False
                        current_packet=anonymous_match_packet(db,room_id)
                        return hashlib.sha256(current_packet.encode('utf-8')).hexdigest()==evidence_revision
                persona=profile.get('_persona') or {}
                platform_prompt=('你是多人图灵测试的独立裁判。你必须只根据匿名代号及参赛者回答，判断每个代号实际是人类还是 AI。'
                    '不能访问或猜测真实身份、模型来源、账号资料。对所有代号都必须给出判断。'
                    '严格返回 JSON 对象，不要使用 Markdown 代码块或附加说明。结构：'
                    '{"predictions":{"A":"Human"},"evidence":"判断依据","confidence":0,"weakness":"最不确定之处","possible_error":"可能误判原因"}。'
                    'predictions 的值只能是 Human 或 AI，confidence 必须为 0 到 100 的整数。')
                result=await model_call(profile,[
                    {'role':'system','content':compose_system_prompt(platform_prompt,persona,task='judge_verdict',final_verdict=True)},
                    {'role':'user','content':packet}],key,preflight,
                    operation_id=operation_id)
                payload=parse_json_object(result['text'])
                verdict=VerdictData.model_validate(payload)
                if set(verdict.predictions)!=set(roster) or not all(v in ('Human','AI') for v in verdict.predictions.values()):
                    raise ModelAPIError('AI 裁判没有为所有匿名代号给出有效的 Human / AI 判断。')
                if not verdict.evidence.strip():
                    raise ModelAPIError('AI 裁判没有提供判断依据。')
                with connection(immediate=True) as db:
                    current=db.execute('SELECT * FROM rooms WHERE id=?',(room_id,)).fetchone()
                    if not current or current['match_number']!=match_number or current['status']!='open':
                        finish_model_operation_in_db(db,operation_id,'stale',error='生成期间比赛场次或状态发生变化，旧判决未保存。')
                        return {'judge_id':judge_id,'status':'skipped'}
                    if not model_call_actor_valid(db,room_id,actor_id,session_hash) or not model_profile_snapshot_valid(db,profile):
                        finish_model_operation_in_db(db,operation_id,'stale',error='生成期间登录权限或模型配置所属账号发生变化，旧判决未保存。')
                        return {'judge_id':judge_id,'status':'skipped'}
                    binding=db.execute('SELECT model_profile_id FROM ai_judges WHERE room_id=? AND id=? AND removed_at IS NULL',
                                       (room_id,judge_id)).fetchone()
                    if not binding or binding['model_profile_id']!=profile['id']:
                        finish_model_operation_in_db(db,operation_id,'stale',error='生成期间 AI 裁判席绑定发生变化，旧判决未保存。')
                        return {'judge_id':judge_id,'status':'skipped'}
                    states=db.execute('SELECT status FROM rounds WHERE room_id=?',(room_id,)).fetchall()
                    if not states or any(x['status']!='revealed' for x in states):
                        finish_model_operation_in_db(db,operation_id,'stale',error='比赛资料在模型判断期间发生变化，已废弃旧判决，请重新生成。')
                        return {'judge_id':judge_id,'status':'skipped',
                                'reason':'比赛资料发生变化，旧判决已作废。'}
                    current_packet=anonymous_match_packet(db,room_id)
                    current_revision=hashlib.sha256(current_packet.encode('utf-8')).hexdigest()
                    if current_revision!=evidence_revision:
                        finish_model_operation_in_db(db,operation_id,'stale',error='比赛资料在模型判断期间发生变化，已废弃旧判决，请重新生成。')
                        return {'judge_id':judge_id,'status':'skipped',
                                'reason':'比赛资料发生变化，旧判决已作废。'}
                    if db.execute('SELECT 1 FROM ai_judge_verdicts WHERE room_id=? AND ai_judge_id=?',
                                  (room_id,judge_id)).fetchone():
                        finish_model_operation_in_db(db,operation_id,'stale',error='该 AI 裁判已经锁定判断，旧结果未重复保存。')
                        return {'judge_id':judge_id,'status':'skipped'}
                    locked=utcnow()
                    data=verdict.model_dump()
                    data['locked_at']=locked
                    db.execute('INSERT INTO ai_judge_verdicts(room_id,ai_judge_id,verdict_json,locked_at) VALUES(?,?,?,?)',
                               (room_id,judge_id,json.dumps(data,ensure_ascii=False),locked))
                    log_event(db,room_id,current['current_round'],'ai_judge_verdict_locked','AI 裁判','模型 API 已自动完成最终判断并锁定')
                    finish_model_operation_in_db(db,operation_id,'completed',result_applied=True)
                await app.state.hub.notify(room_id,'ai_judge_verdict_locked')
                return {'judge_id':judge_id,'status':'generated','usage':result['usage']}
            except ModelRequestLimitReached as exc:
                return {'judge_id':judge_id,'status':'blocked','error':str(exc)}
            except ModelCallCancelled:
                return {'judge_id':judge_id,'status':'skipped'}
            except ModelAPIError as exc:
                await finish_and_notify_model_operation(operation_id,'failed',error=exc)
                return {'judge_id':judge_id,'status':'failed','error':str(exc)}
            except Exception as exc:
                await finish_and_notify_model_operation(operation_id,'failed',error=exc)
                return {'judge_id':judge_id,'status':'failed','error':'AI 裁判返回格式无效或模型调用失败，请检查配置后重试。'}

        results=await asyncio.gather(*(generate_one(profile) for profile in profiles))
        return {'generated':sum(x['status']=='generated' for x in results),
                'skipped':sum(x['status']=='skipped' for x in results),
                'blocked':sum(x['status']=='blocked' for x in results),
                'failed':[x for x in results if x['status']=='failed' and not x.get('replayed')],'results':results}


    @app.post('/api/rooms/{room_id}/model-operations/{operation_id}/retry')
    async def retry_model_operation(room_id:int,operation_id:int,request:Request):
        with connection() as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            task=db.execute('SELECT * FROM model_operation_tasks WHERE id=? AND room_id=?',
                            (operation_id,room_id)).fetchone()
            if not task:
                raise HTTPException(404,'模型任务不存在或已随比赛记录清理。')
            if task['workflow_id'] is not None:
                raise HTTPException(409,'此席位属于服务端工作流，请恢复整个工作流以遵守统一重试预算和执行代次。')
            if task['state'] not in ('failed','interrupted','blocked'):
                raise HTTPException(409,'只有失败、中断或额度阻止的任务可以重试。')
            if task['match_number']!=room['match_number'] or task['round_number']!=room['current_round']:
                raise HTTPException(409,'任务所属比赛场次或轮次已变化，不能重试旧任务。')
            if room['status']!='open' or room['verdict_locked_at']:
                raise HTTPException(409,'比赛已结束或判决已锁定，不能重试。')
            profile_row=db.execute('''SELECT mp.*,u.deleted_at AS owner_deleted_at
                FROM model_profiles mp JOIN users u ON u.id=mp.owner_user_id
                WHERE mp.id=? AND mp.owner_user_id=?''',
                (task['profile_id'],task['profile_owner_user_id'])).fetchone()
            if not profile_row or model_profile_credential_status(dict(profile_row))!='ok':
                raise HTTPException(409,'原模型配置已删除或不可用，请先修复配置并重新绑定。')
            profile=dict(profile_row)
            if task['persona_snapshot_id'] is not None:
                snapshot=db.execute('SELECT * FROM match_seat_persona_snapshots WHERE id=? AND room_id=? AND match_number=?',
                    (task['persona_snapshot_id'],room_id,task['match_number'])).fetchone()
                frozen_profile=load_frozen_model_profile(db,snapshot) if snapshot else None
                if not frozen_profile:
                    raise HTTPException(409,'本场冻结模型配置或其凭据所有权已失效，不能重试。')
                profile=frozen_profile
            if model_profile_snapshot_hash(profile)!=task['profile_snapshot_hash']:
                raise HTTPException(409,'原模型配置已发生变化，请确认新配置后从当前阶段重新发起。')
            purpose=task['purpose']
            target_key=task['target_key']
            if purpose=='judge_question':
                rnd=current_round(db,room)
                if rnd['number']!=task['round_number'] or rnd['status']!='draft':
                    raise HTTPException(409,'当前轮次已开始或变化，不能重试出题。')
                if active_participant_count(db,room_id)<2:
                    raise HTTPException(409,'至少需要两名在场参赛者才能重新出题。')
                judge=db.execute('SELECT model_profile_id,label FROM ai_judges WHERE room_id=? AND id=? AND removed_at IS NULL',
                                 (room_id,int(target_key))).fetchone()
                if not judge or judge['model_profile_id']!=task['profile_id']:
                    raise HTTPException(409,'AI 裁判席已删除或更换绑定，不能重试旧任务。')
                if db.execute('SELECT 1 FROM ai_judge_questions WHERE room_id=? AND round_number=? AND ai_judge_id=?',
                              (room_id,task['round_number'],int(target_key))).fetchone():
                    raise HTTPException(409,'该 AI 裁判已提交问题，无需重试。')
                roster=aliases(db,room_id)[2]
                persona=json.loads(db.execute('SELECT config_json FROM match_seat_persona_snapshots WHERE id=?',(task['persona_snapshot_id'],)).fetchone()['config_json']) if task['persona_snapshot_id'] is not None else {}
                history=anonymous_match_packet(db,room_id,task['round_number']-1,persona.get('history_rounds',5))
                revision=hashlib.sha256(
                    (str(task['round_number'])+'|'+','.join(roster)+'|'+history).encode('utf-8')).hexdigest()
                if revision!=task['context_revision']:
                    raise HTTPException(409,'本次出题依据已变化，请从当前阶段重新发起。')
                target_judge_id=int(target_key)
                retry_function=generate_ai_judge_questions
            elif purpose=='ai_answer':
                rnd=current_round(db,room)
                if rnd['number']!=task['round_number'] or rnd['status']!='collecting':
                    raise HTTPException(409,'当前轮次已结束或变化，不能重试回答。')
                seat=db.execute('SELECT name,model_profile_id FROM ai_players WHERE room_id=? AND alias=? AND removed_at IS NULL',
                                (room_id,target_key)).fetchone()
                if not seat or seat['model_profile_id']!=task['profile_id']:
                    raise HTTPException(409,'AI 参赛席已删除或更换绑定，不能重试旧任务。')
                if db.execute('SELECT 1 FROM answers WHERE round_id=? AND alias=?',
                              (rnd['id'],target_key)).fetchone():
                    raise HTTPException(409,'该 AI 参赛席已提交回答，无需重试。')
                persona=json.loads(db.execute('SELECT config_json FROM match_seat_persona_snapshots WHERE id=?',(task['persona_snapshot_id'],)).fetchone()['config_json']) if task['persona_snapshot_id'] is not None else {}
                history=anonymous_player_history(db,room_id,target_key,task['round_number']-1,persona.get('history_rounds',5))
                revision=hashlib.sha256((rnd['question']+'\0'+history).encode('utf-8')).hexdigest()
                if revision!=task['context_revision']:
                    raise HTTPException(409,'回答所依据的问题或历史资料已变化，不能重试旧任务。')
                target_alias=target_key
                retry_function=generate_ai_answers
            elif purpose=='judge_verdict':
                rounds=db.execute('SELECT status FROM rounds WHERE room_id=? ORDER BY number',(room_id,)).fetchall()
                if not rounds or any(row['status']!='revealed' for row in rounds):
                    raise HTTPException(409,'所有轮次必须保持已揭晓状态，才能重试最终判断。')
                judge=db.execute('SELECT model_profile_id FROM ai_judges WHERE room_id=? AND id=? AND removed_at IS NULL',
                                 (room_id,int(target_key))).fetchone()
                if not judge or judge['model_profile_id']!=task['profile_id']:
                    raise HTTPException(409,'AI 裁判席已删除或更换绑定，不能重试旧任务。')
                if db.execute('SELECT 1 FROM ai_judge_verdicts WHERE room_id=? AND ai_judge_id=?',
                              (room_id,int(target_key))).fetchone():
                    raise HTTPException(409,'该 AI 裁判已锁定判断，无需重试。')
                packet=anonymous_match_packet(db,room_id)
                revision=hashlib.sha256(packet.encode('utf-8')).hexdigest()
                if revision!=task['context_revision']:
                    raise HTTPException(409,'最终判断依据已变化，不能重试旧任务。')
                target_judge_id=int(target_key)
                retry_function=generate_ai_judge_verdicts
            else:
                raise HTTPException(409,'此类模型任务不支持重试。')
            if room['model_request_limit'] is not None and model_request_count(
                    db,room_id,room['match_number'])>=room['model_request_limit']:
                raise HTTPException(409,'本场模型请求次数仍已达到上限，请先提高上限。')
        request.state.model_operation_retry_of=operation_id
        if purpose=='judge_question':
            return await retry_function(room_id,request,target_judge_id=target_judge_id)
        if purpose=='ai_answer':
            return await retry_function(room_id,request,target_alias=target_alias)
        return await retry_function(room_id,request,target_judge_id=target_judge_id)

    @app.post('/api/rooms/{room_id}/ai-judges/{judge_id}/verdict')
    async def lock_ai_judge_verdict(room_id:int,judge_id:int,body:VerdictData,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            if not db.execute('SELECT 1 FROM ai_judges WHERE room_id=? AND id=? AND removed_at IS NULL',
                              (room_id,judge_id)).fetchone():
                raise HTTPException(404,'AI 裁判席不存在。')
            if room['status']!='open' or room['verdict_locked_at']:
                raise HTTPException(409,'比赛已结束或历史判决已锁定。')
            if db.execute('SELECT 1 FROM ai_judge_verdicts WHERE room_id=? AND ai_judge_id=?',
                          (room_id,judge_id)).fetchone():
                raise HTTPException(409,'此 AI 裁判判断已锁定，不能修改。')
            _,_,roster=aliases(db,room_id)
            if set(body.predictions)!=set(roster) or not all(
                v in ('Human','AI') for v in body.predictions.values()):
                raise HTTPException(422,'必须给每个匿名代号选择 Human 或 AI。')
            rounds=db.execute('SELECT status FROM rounds WHERE room_id=?',(room_id,)).fetchall()
            if not rounds or any(r['status']!='revealed' for r in rounds):
                raise HTTPException(409,'所有已创建轮次必须统一揭晓后才能锁定结论。')
            payload=body.model_dump()
            payload['locked_at']=utcnow()
            db.execute('INSERT INTO ai_judge_verdicts(room_id,ai_judge_id,verdict_json,locked_at) VALUES(?,?,?,?)',
                       (room_id,judge_id,json.dumps(payload,ensure_ascii=False),utcnow()))
            # 日志不包含内容，防止在最终揭晓前泄露判断。
            log_event(db,room_id,room['current_round'],'ai_judge_verdict_locked','管理员','AI 裁判判决已手动转录并锁定')
        await app.state.hub.notify(room_id,'ai_judge_verdict_locked')
        return {'ok':True}

    @app.post('/api/rooms/{room_id}/reveal')
    async def reveal(room_id:int,request:Request):
        with connection(immediate=True) as db:
            u=caller(request,db,mutate=True)
            room,_=require_room_manager(db,room_id,u)
            judges=judge_records(db,room_id)
            if judges:
                if room['status']!='open' or not all(bool(j['locked']) for j in judges):
                    raise HTTPException(409,'所有独立裁判均需锁定结论后才能揭晓。')
            elif room['status']!='open' or not room['verdict_locked_at']:
                raise HTTPException(409,'必须先锁定裁判最终判断才可揭晓。')
            r=current_round(db,room)
            if r['status']!='revealed' or db.execute(
                "SELECT 1 FROM rounds WHERE room_id=? AND status!='revealed' LIMIT 1", (room_id,)
            ).fetchone():
                raise HTTPException(409,'还有轮次的回答未公开。')
            human_rows=db.execute('''SELECT m.user_id,m.alias FROM members m
                JOIN users u ON u.id=m.user_id
                WHERE m.room_id=? AND m.removed_at IS NULL AND u.deleted_at IS NULL
                ORDER BY m.user_id''',(room_id,)).fetchall()
            name_lock_user_ids=room_lock_user_ids(db,room_id)
            roster=aliases(db,room_id)[2]
            settlement=settle_match_points(db,room,human_rows,roster,judges,utcnow())
            finished_at=utcnow()
            db.execute('UPDATE rooms SET status=?,revealed_at=? WHERE id=?',('finished',finished_at,room_id))
            db.execute("""UPDATE model_operation_tasks SET state='stale',finished_at=?,updated_at=?,
                error_message='比赛已正式完赛；迟到的模型结果不得应用。',result_applied=0
                WHERE room_id=? AND match_number=? AND state IN ('queued','requesting')""",
                (finished_at,finished_at,room_id,room['match_number']))
            db.execute("""UPDATE round_workflows SET state='cancelled',stage='cancelled',
                execution_generation=execution_generation+1,worker_token=NULL,waiting_reason=NULL,
                error_message='比赛已正式完赛，工作流已停止。',finished_at=?,updated_at=?
                WHERE room_id=? AND match_number=? AND state IN
                ('queued','generating_questions','starting_round','generating_answers',
                 'waiting_input','blocked','failed')""",
                (finished_at,finished_at,room_id,room['match_number']))
            clear_room_chat(db,room_id,room['match_number'])
            finished_match=room['match_number']
            log_event(db,room_id,room['current_round'],'identity_revealed','管理员','已揭晓真实身份与裁判得分')
        await app.state.hub.notify(room_id,'identity_revealed')
        await app.state.hub.clear_chat(room_id,finished_match)
        await app.state.hub.notify_accounts(name_lock_user_ids, {'type':'name_lock_updated'})
        await app.state.hub.notify_accounts(settlement.keys(), {'type':'points_updated'})
        return {'ok':True}

    @app.websocket('/ws/rooms/{room_id}')
    async def socket(websocket:WebSocket,room_id:int):
        if not check_origin(websocket.headers):
            await websocket.close(code=1008)
            return
        try:
            with connection() as db:
                u=auth(db,websocket.cookies.get(COOKIE))
                expected_uid=websocket.query_params.get('uid')
                if expected_uid is not None and expected_uid!=u['uid']:
                    raise HTTPException(403, '登录账号已变更。')
                permission(db,room_id,u)
        except HTTPException:
            await websocket.close(code=1008)
            return
        await websocket.accept()
        clients=app.state.hub.groups.setdefault(room_id,set())
        clients.add(websocket)
        try:
            await websocket.send_json({'type':'connected','room_id':room_id})
            while True:
                raw=await websocket.receive_text()
                if len(raw)>512:
                    continue
                try:
                    msg=json.loads(raw)
                except (json.JSONDecodeError,TypeError):
                    continue
                if not isinstance(msg,dict) or msg.get('type')!='typing' or type(msg.get('active')) is not bool:
                    continue
                try:
                    with connection() as db:
                        user=auth(db,websocket.cookies.get(COOKIE))
                        room,mine=permission(db,room_id,user)
                        rnd=current_round(db,room)
                        valid=bool(mine) and room['status']=='open' and rnd['status']=='collecting' and not round_deadline_expired(rnd) and (
                            msg.get('round')==rnd['number']) and (
                            'match_number' not in msg or msg['match_number']==room['match_number']) and not db.execute(
                            'SELECT 1 FROM answers WHERE round_id=? AND alias=?',(rnd['id'],mine)).fetchone()
                    existing=app.state.hub.typing.get(room_id,{}).get(websocket)
                    if valid and ((bool(existing) and msg['active']) or (not existing and not msg['active'])):
                        continue
                    if not valid:
                        app.state.hub.typing.get(room_id,{}).pop(websocket,None)
                    elif msg['active']:
                        app.state.hub.typing.setdefault(room_id,{})[websocket]=mine
                    else:
                        app.state.hub.typing.get(room_id,{}).pop(websocket,None)
                    await app.state.hub.typing_status(room_id)
                except HTTPException:
                    await websocket.close(code=1008)
                    break
        except WebSocketDisconnect:
            pass
        finally:
            clients.discard(websocket)
            app.state.hub.typing.get(room_id,{}).pop(websocket,None)
            await app.state.hub.typing_status(room_id)

    app.state.workflow_worker=PersistentWorkflowWorker(
        claim_next=claim_next_workflow,
        process=process_round_workflow,
        on_error=fail_round_workflow,
        poll_interval=0.5,
    )

    @app.on_event('startup')
    async def start_round_workflow_worker():
        await app.state.workflow_worker.start()
        app.state.workflow_worker.wake()

    @app.on_event('shutdown')
    async def stop_round_workflow_worker():
        await app.state.workflow_worker.stop()

    register_social_routes(
        app, connection=connection, caller=caller, hub=app.state.hub,
        auth=auth, db_open=db_open, check_origin=check_origin, cookie=COOKIE,
        user_uid=user_uid, lookup_account=lookup_account, norm_text=norm_text,
        utcnow=utcnow, points_state=points_state,
        require_room_manager=require_room_manager,
        validate_discovery_room=validate_discovery_room,
        validate_discovery_join=validate_discovery_join,
        join_room_seat=join_room_seat,
    )

    return app


# Tooling may import shared helpers without initializing DB_PATH. The normal
# ASGI entrypoint keeps the default app construction unchanged.
if os.getenv('TURING_LAB_SKIP_DEFAULT_APP') == '1':
    app = None
else:
    app=create_app()


