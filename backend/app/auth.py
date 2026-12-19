import base64
import json
import hmac
import hashlib
import time
from typing import Optional, Dict

from .config import settings

# Simple signed session token (mini-JWT-like) using HMAC-SHA256 with SECRET_KEY.
# Token format: base64url(payload_json).signature_hex
# payload contains: {"user": {...}, "exp": unix_ts}

SESSION_DEFAULT_SECONDS = 7 * 24 * 3600


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _b64url_decode(s: str) -> bytes:
    padding = "=" * (-len(s) % 4)
    return base64.urlsafe_b64decode((s + padding).encode())


def create_session_token(user: Dict, expires_seconds: int = SESSION_DEFAULT_SECONDS) -> str:
    payload = {"user": user, "exp": int(time.time()) + int(expires_seconds)}
    payload_json = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode()
    payload_b64 = _b64url_encode(payload_json)
    secret = settings.SECRET_KEY.encode()
    sig = hmac.new(secret, payload_b64.encode(), hashlib.sha256).hexdigest()
    return f"{payload_b64}.{sig}"


def verify_session_token(token: str) -> Optional[Dict]:
    try:
        parts = token.split(".")
        if len(parts) != 2:
            return None
        payload_b64, sig_hex = parts
        secret = settings.SECRET_KEY.encode()
        expected_sig = hmac.new(secret, payload_b64.encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(expected_sig, sig_hex):
            return None
        payload_json = _b64url_decode(payload_b64)
        payload = json.loads(payload_json)
        if "exp" not in payload or "user" not in payload:
            return None
        if int(time.time()) > int(payload["exp"]):
            return None
        return payload["user"]
    except Exception:
        return None