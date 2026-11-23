"""Authentication: register, login, logout, current-user check.

Uses Flask's signed-cookie sessions to remember the logged-in user id.
Passwords are hashed with werkzeug.security (pbkdf2:sha256 with per-user salt).
"""

from __future__ import annotations

import re
from functools import wraps
from typing import Any
from urllib.parse import urlsplit

from psycopg2.errors import UniqueViolation

from flask import Blueprint, current_app, jsonify, request, session
from werkzeug.security import check_password_hash, generate_password_hash

from billing import ensure_usage_row, usage_summary
from db import fetch_one, execute

bp = Blueprint("auth", __name__)

USERNAME_RE = re.compile(r"^[A-Za-z0-9_.-]{3,32}$")
PASSWORD_MIN_LEN = 6


def current_user_id() -> int | None:
    uid = session.get("uid")
    return int(uid) if uid else None


def current_user() -> dict[str, Any] | None:
    uid = current_user_id()
    if not uid:
        return None
    return fetch_one(
        "SELECT id, username, email, display_name, plan_tier, created_at FROM users WHERE id = %s",
        (uid,),
    )


def login_required(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        if not current_user_id():
            return jsonify({"ok": False, "error": "Not signed in."}), 401
        return fn(*args, **kwargs)
    return wrapper


def _serialize_user(row: dict[str, Any], usage: dict[str, Any] | None = None) -> dict[str, Any]:
    data = {
        "id": row["id"],
        "username": row["username"],
        "email": row.get("email"),
        "displayName": row.get("display_name") or "",
        "planTier": (row.get("plan_tier") or "free").lower(),
    }
    if usage:
        data["usage"] = usage
    return data


def _validate_credentials(payload: dict[str, Any]) -> tuple[str, str, str | None] | tuple[None, None, None]:
    """Return (username, password, email) or (None, None, None) — caller checks."""
    username = (payload.get("username") or "").strip()
    password = payload.get("password") or ""
    email = (payload.get("email") or "").strip() or None
    if not username or not password:
        return (None, None, None)
    return (username, password, email)


@bp.route("/api/auth/me", methods=["GET"])
def me():
    user = current_user()
    if not user:
        return jsonify({"ok": False, "error": "Not signed in."}), 401
    usage = usage_summary(user["id"], user.get("plan_tier"))
    return jsonify({"ok": True, "user": _serialize_user(user, usage)})


@bp.route("/api/auth/register", methods=["POST", "OPTIONS"])
def register():
    if request.method == "OPTIONS":
        return ("", 204)
    current_app.logger.info("POST /api/auth/register")
    payload = request.get_json(silent=True) or {}
    if not isinstance(payload, dict) or any(not isinstance(payload.get(k, ""), str) for k in ("username", "password", "email")):
        return jsonify({"ok": False, "error": "Account fields must be text."}), 400
    username, password, email = _validate_credentials(payload)
    if not username:
        return jsonify({"ok": False, "error": "Username and password are required."}), 400
    if not USERNAME_RE.match(username):
        return jsonify({
            "ok": False,
            "error": "Username must be 3–32 chars, letters/numbers/._- only."
        }), 400
    if "confirmPassword" in payload and payload["confirmPassword"] != password:
        return jsonify({"ok": False, "error": "Passwords do not match."}), 400
    if len(password) > 1024 or len(password) < PASSWORD_MIN_LEN:
        return jsonify({
            "ok": False,
            "error": f"Password must be at least {PASSWORD_MIN_LEN} characters."
        }), 400

    existing = fetch_one("SELECT id FROM users WHERE username = %s", (username,))
    if existing:
        return jsonify({"ok": False, "error": "That username is taken."}), 409

    if email and (len(email) > 254 or not re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", email)):
        return jsonify({"ok": False, "error": "Enter a valid email address."}), 400
    password_hash = generate_password_hash(password)
    try:
        row = fetch_one(
            "INSERT INTO users (username, email, password_hash) "
            "VALUES (%s, %s, %s) "
            "RETURNING id, username, email, plan_tier, created_at",
            (username, email, password_hash),
        )
    except UniqueViolation:
        return jsonify({"ok": False, "error": "That username or email is already in use."}), 409
    if not row:
        return jsonify({"ok": False, "error": "Failed to create account."}), 500
    ensure_usage_row(int(row["id"]))

    session.clear()
    session["uid"] = row["id"]
    session.permanent = True
    usage = usage_summary(int(row["id"]), row.get("plan_tier"))
    return jsonify({"ok": True, "user": _serialize_user(row, usage)})


@bp.route("/api/auth/login", methods=["POST", "OPTIONS"])
def login():
    if request.method == "OPTIONS":
        return ("", 204)
    payload = request.get_json(silent=True) or {}
    username, password, _ = _validate_credentials(payload)
    if not username:
        return jsonify({"ok": False, "error": "Username and password are required."}), 400

    row = fetch_one(
        "SELECT id, username, email, display_name, password_hash, plan_tier, auth_version FROM users WHERE username = %s",
        (username,),
    )
    if not row or not check_password_hash(row["password_hash"], password):
        return jsonify({"ok": False, "error": "Invalid username or password."}), 401

    session.clear()
    session["uid"] = row["id"]
    session["auth_version"] = row.get("auth_version", 0)
    session.permanent = True
    usage = usage_summary(int(row["id"]), row.get("plan_tier"))
    return jsonify({"ok": True, "user": _serialize_user(row, usage)})


@bp.route("/api/auth/logout", methods=["POST"])
def logout():
    session.clear()
    return jsonify({"ok": True})


@bp.before_app_request
def check_session_version():
    """A password change invalidates previously issued signed session cookies."""
    if request.path.startswith("/api/") and session.get("uid"):
        row = fetch_one("SELECT auth_version FROM users WHERE id = %s", (session["uid"],))
        if not row or row["auth_version"] != session.get("auth_version", 0):
            session.clear()
            return jsonify({"ok": False, "error": "Please sign in again."}), 401


def _settings_payload():
    origin = request.headers.get("Origin")
    if origin and urlsplit(origin).netloc != request.host:
        return None
    payload = request.get_json(silent=True)
    return payload if isinstance(payload, dict) else None


@bp.route("/api/auth/profile", methods=["PUT"])
@login_required
def update_profile():
    payload = _settings_payload()
    if payload is None:
        return jsonify({"ok": False, "error": "Send a same-origin JSON request."}), 400
    if any(not isinstance(payload.get(k, ""), str) for k in ("username", "email", "displayName", "currentPassword")):
        return jsonify({"ok": False, "error": "Profile fields must be text."}), 400
    username = payload.get("username", "").strip()
    email = payload.get("email", "").strip() or None
    name = payload.get("displayName", "").strip()
    if not USERNAME_RE.fullmatch(username):
        return jsonify({"ok": False, "error": "Username must be 3–32 chars, letters/numbers/._- only."}), 400
    if len(name) > 100 or (email and (len(email) > 254 or not re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", email))):
        return jsonify({"ok": False, "error": "Use a name up to 100 characters and a valid email address."}), 400
    uid = current_user_id()
    user = fetch_one("SELECT password_hash FROM users WHERE id = %s", (uid,))
    if not user or not check_password_hash(user["password_hash"], payload.get("currentPassword", "")):
        return jsonify({"ok": False, "error": "Current password is incorrect."}), 403
    try:
        row = fetch_one(
            "UPDATE users SET username = %s, email = %s, display_name = %s, updated_at = NOW() "
            "WHERE id = %s RETURNING id, username, email, display_name, plan_tier",
            (username, email, name, uid),
        )
    except UniqueViolation:
        return jsonify({"ok": False, "error": "That username or email is already in use."}), 409
    return jsonify({"ok": True, "user": _serialize_user(row)})


@bp.route("/api/auth/password", methods=["PUT"])
@login_required
def change_password():
    payload = _settings_payload()
    if payload is None:
        return jsonify({"ok": False, "error": "Send a same-origin JSON request."}), 400
    current, password, confirmation = (payload.get(k) for k in ("currentPassword", "newPassword", "confirmPassword"))
    if any(not isinstance(v, str) for v in (current, password, confirmation)):
        return jsonify({"ok": False, "error": "All password fields are required."}), 400
    if len(password) < PASSWORD_MIN_LEN or len(password) > 1024:
        return jsonify({"ok": False, "error": "New password must be 6–1024 characters."}), 400
    if password != confirmation:
        return jsonify({"ok": False, "error": "Passwords do not match."}), 400
    if current == password:
        return jsonify({"ok": False, "error": "Choose a different new password."}), 400
    uid = current_user_id()
    user = fetch_one("SELECT password_hash FROM users WHERE id = %s", (uid,))
    if not user or not check_password_hash(user["password_hash"], current):
        return jsonify({"ok": False, "error": "Current password is incorrect."}), 403
    row = fetch_one(
        "UPDATE users SET password_hash = %s, auth_version = auth_version + 1, updated_at = NOW() "
        "WHERE id = %s AND password_hash = %s RETURNING auth_version",
        (generate_password_hash(password), uid, user["password_hash"]),
    )
    if not row:
        return jsonify({"ok": False, "error": "Account changed. Please sign in again."}), 409
    session.clear()
    session["uid"] = uid
    session["auth_version"] = row["auth_version"]
    session.permanent = True
    return jsonify({"ok": True})
