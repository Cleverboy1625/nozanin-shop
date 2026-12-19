from typing import Optional
from fastapi import Header, HTTPException, Depends, Request
from sqlalchemy.orm import Session
from .database import get_db
from .telegram_verify import verify_init_data
from . import models
from .config import is_configured_admin
from .auth import verify_session_token


def get_optional_user(request: Request, x_telegram_init_data: str = Header(default="")) -> Optional[dict]:
    """Session cookie yoki X-Telegram-Init-Data bo'lsa foydalanuvchini qaytaradi, aks holda None."""
    token = request.cookies.get("session")
    if token:
        user = verify_session_token(token)
        if user:
            return user
    if x_telegram_init_data:
        return verify_init_data(x_telegram_init_data)
    return None


def get_current_user(request: Request, x_telegram_init_data: str = Header(default="")):
    """Har bir so'rovda birinchi navbatda session cookie ("session") orqali tekshiradi.
    Agar cookie mavjud bo'lmasa, eski X-Telegram-Init-Data header orqali tekshiradi (legacy).
    """
    user = get_optional_user(request, x_telegram_init_data)
    if not user:
        raise HTTPException(status_code=401, detail="Telegram autentifikatsiyasi muvaffaqiyatsiz (initData yoki session yo'q)")
    return user


def require_admin(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    admin = db.query(models.Admin).filter(models.Admin.telegram_user_id == user["id"]).first()
    if admin and admin.role == "admin":
        return user
    if is_configured_admin(user["id"]):
        return user
    raise HTTPException(status_code=403, detail="Bu amal faqat administratorlar uchun")


def require_seller_or_admin(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    if is_configured_admin(user["id"]):
        return user
    staff = db.query(models.Admin).filter(models.Admin.telegram_user_id == user["id"]).first()
    if staff and staff.role in {"admin", "seller"}:
        return user
    raise HTTPException(status_code=403, detail="Bu amal faqat sotuvchi yoki administrator uchun")


def require_staff(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    staff = db.query(models.Admin).filter(models.Admin.telegram_user_id == user["id"]).first()
    if staff or is_configured_admin(user["id"]):
        return user
    raise HTTPException(status_code=403, detail="Bu amal uchun sotuvchi yoki administrator huquqi kerak")
