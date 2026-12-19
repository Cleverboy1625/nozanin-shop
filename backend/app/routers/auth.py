from fastapi import APIRouter, Request, Header, HTTPException, Response

from ..telegram_verify import verify_init_data
from ..auth import create_session_token

router = APIRouter(prefix="/api/auth", tags=["auth"])


@router.post("/telegram-login")
async def telegram_login(request: Request, x_telegram_init_data: str = Header(default="")):
    """Accepts X-Telegram-Init-Data header (or JSON body {'init_data': '...'}).
    Verifies init_data and sets HttpOnly session cookie.
    """
    init_data = x_telegram_init_data
    if not init_data:
        try:
            body = await request.json()
        except Exception:
            body = None
        init_data = body.get("init_data") if isinstance(body, dict) else None
    user = verify_init_data(init_data or "")
    if not user:
        raise HTTPException(status_code=401, detail="Telegram init_data validation failed")

    token = create_session_token(user)
    is_https = (
        request.url.scheme == "https"
        or request.headers.get("x-forwarded-proto", "").lower() == "https"
    )

    resp = Response(content='{"ok": true}', media_type="application/json")
    resp.set_cookie(
        key="session",
        value=token,
        httponly=True,
        samesite="lax",
        secure=is_https,
        max_age=7 * 24 * 3600,
        path="/",
    )
    return resp


@router.post("/logout")
async def logout():
    resp = Response(content='{"ok": true}', media_type="application/json")
    resp.delete_cookie("session", path="/")
    return resp
