from datetime import datetime
from typing import List, Optional

from fastapi import APIRouter, BackgroundTasks, Depends
from sqlalchemy import func
from sqlalchemy.orm import Session

from .. import models, schemas
from ..database import get_db
from ..deps import get_current_user, require_admin
from ..report_service import send_broadcast_messages

router = APIRouter(prefix="/api/users", tags=["users"])


def upsert_shop_user(
    db: Session,
    telegram_user_id: int,
    first_name: Optional[str] = None,
    last_name: Optional[str] = None,
    username: Optional[str] = None,
    language: Optional[str] = None,
    phone: Optional[str] = None,
    saved_address: Optional[str] = None,
    saved_latitude: Optional[str] = None,
    saved_longitude: Optional[str] = None,
) -> models.ShopUser:
    row = (
        db.query(models.ShopUser)
        .filter(models.ShopUser.telegram_user_id == telegram_user_id)
        .first()
    )
    if not row:
        row = models.ShopUser(telegram_user_id=telegram_user_id, language="uz")
        db.add(row)
    if first_name is not None and str(first_name).strip():
        row.first_name = str(first_name).strip()
    if last_name is not None and str(last_name).strip():
        row.last_name = str(last_name).strip()
    if username is not None and str(username).strip():
        row.username = str(username).strip()
    if language in {"uz", "ru"}:
        row.language = language
    if phone is not None and str(phone).strip():
        row.phone = str(phone).strip()
    if saved_address is not None and str(saved_address).strip():
        row.saved_address = str(saved_address).strip()
    if saved_latitude is not None:
        row.saved_latitude = str(saved_latitude)
    if saved_longitude is not None:
        row.saved_longitude = str(saved_longitude)
    row.last_seen_at = datetime.utcnow()
    return row


def _user_dict(user_row: models.ShopUser, orders_count: int = 0, total_spent: int = 0) -> dict:
    return {
        "id": user_row.id,
        "telegram_user_id": user_row.telegram_user_id,
        "first_name": user_row.first_name,
        "last_name": user_row.last_name,
        "username": user_row.username,
        "language": getattr(user_row, "language", None) or "uz",
        "phone": user_row.phone,
        "saved_address": user_row.saved_address,
        "saved_latitude": user_row.saved_latitude,
        "saved_longitude": user_row.saved_longitude,
        "orders_count": orders_count,
        "total_spent": total_spent,
        "created_at": user_row.created_at,
        "last_seen_at": user_row.last_seen_at,
    }


@router.get("/me", response_model=schemas.ShopUserOut)
def get_my_customer_profile(db: Session = Depends(get_db), user: dict = Depends(get_current_user)):
    row = upsert_shop_user(
        db,
        telegram_user_id=user["id"],
        first_name=user.get("first_name"),
        last_name=user.get("last_name"),
        username=user.get("username"),
    )
    db.commit()
    db.refresh(row)
    stats = (
        db.query(func.count(models.Order.id), func.coalesce(func.sum(models.Order.total), 0))
        .filter(models.Order.telegram_user_id == user["id"], models.Order.status != "bekor")
        .one()
    )
    return _user_dict(row, orders_count=stats[0] or 0, total_spent=int(stats[1] or 0))


@router.patch("/me", response_model=schemas.ShopUserOut)
def update_my_customer_profile(
    payload: schemas.ShopUserProfileIn,
    db: Session = Depends(get_db),
    user: dict = Depends(get_current_user),
):
    row = upsert_shop_user(
        db,
        telegram_user_id=user["id"],
        first_name=payload.first_name if payload.first_name is not None else user.get("first_name"),
        last_name=user.get("last_name"),
        username=user.get("username"),
        language=payload.language,
        phone=payload.phone,
        saved_address=payload.saved_address,
        saved_latitude=str(payload.saved_latitude) if payload.saved_latitude is not None else None,
        saved_longitude=str(payload.saved_longitude) if payload.saved_longitude is not None else None,
    )
    db.commit()
    db.refresh(row)
    stats = (
        db.query(func.count(models.Order.id), func.coalesce(func.sum(models.Order.total), 0))
        .filter(models.Order.telegram_user_id == user["id"], models.Order.status != "bekor")
        .one()
    )
    return _user_dict(row, orders_count=stats[0] or 0, total_spent=int(stats[1] or 0))


@router.get("", response_model=List[schemas.ShopUserOut])
def list_shop_users(db: Session = Depends(get_db), _admin=Depends(require_admin)):
    users = db.query(models.ShopUser).order_by(models.ShopUser.last_seen_at.desc()).all()
    order_stats = {
        row[0]: (row[1], int(row[2] or 0))
        for row in (
            db.query(
                models.Order.telegram_user_id,
                func.count(models.Order.id),
                func.coalesce(func.sum(models.Order.total), 0),
            )
            .filter(models.Order.status != "bekor")
            .group_by(models.Order.telegram_user_id)
            .all()
        )
    }
    return [
        _user_dict(
            u,
            orders_count=order_stats.get(u.telegram_user_id, (0, 0))[0],
            total_spent=order_stats.get(u.telegram_user_id, (0, 0))[1],
        )
        for u in users
    ]


@router.post("/broadcast", response_model=schemas.BroadcastOut)
def broadcast_to_users(
    payload: schemas.BroadcastIn,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    _admin=Depends(require_admin),
):
    chat_ids = {
        row[0]
        for row in db.query(models.ShopUser.telegram_user_id).all()
        if row[0]
    }
    # Include past customers who ordered before ShopUser tracking existed
    chat_ids.update(
        row[0]
        for row in db.query(models.Order.telegram_user_id).distinct().all()
        if row[0]
    )
    recipients = sorted(chat_ids)
    if recipients:
        background_tasks.add_task(
            send_broadcast_messages,
            recipients,
            payload.text.strip(),
            payload.image_url.strip() if payload.image_url else None,
        )
    return {"ok": True, "queued_recipients": len(recipients)}
