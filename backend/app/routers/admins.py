from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session
from .. import models, schemas
from ..database import get_db
from ..deps import get_current_user, require_admin
from ..config import is_configured_admin

router = APIRouter(prefix="/api/admins", tags=["admins"])


def _current_admin_or_none(db: Session, telegram_user_id: int):
    return db.query(models.Admin).filter(models.Admin.telegram_user_id == telegram_user_id).first()


@router.get("/me", response_model=schemas.AdminCheckOut)
def check_me(db: Session = Depends(get_db), user: dict = Depends(get_current_user)):
    admin = _current_admin_or_none(db, user["id"])
    configured_admin = is_configured_admin(user["id"])
    if admin or configured_admin:
        # .env dagi asosiy administrator har doim admin bo'ladi. U avval
        # seller sifatida DBga qo'shilgan bo'lsa ham, bu ruxsatni pasaytirmaydi.
        role = "admin" if configured_admin or not admin or admin.role == "admin" else admin.role
        return {
            "is_admin": role == "admin",
            "is_seller": role in {"seller", "courier"},
            "role": role,
            "user_id": user["id"],
            "full_name": admin.full_name if admin else None,
            "is_superadmin": configured_admin,
            "admin_id": admin.id if admin else None,
        }
    return {"is_admin": False, "is_seller": False, "role": None, "user_id": user["id"]}


@router.get("/profile", response_model=schemas.AdminOut)
def get_my_profile(db: Session = Depends(get_db), user: dict = Depends(get_current_user)):
    admin = _current_admin_or_none(db, user["id"])
    if not admin and is_configured_admin(user["id"]):
        admin = models.Admin(
            telegram_user_id=user["id"],
            full_name=user.get("first_name"),
            role="admin",
            orders_enabled=1,
        )
        db.add(admin)
        db.commit()
        db.refresh(admin)
    if not admin:
        raise HTTPException(404, "Profil topilmadi")
    return admin


@router.patch("/profile", response_model=schemas.AdminOut)
def update_my_profile(payload: schemas.ProfileUpdate, db: Session = Depends(get_db), user: dict = Depends(get_current_user)):
    admin = _current_admin_or_none(db, user["id"])
    if not admin and is_configured_admin(user["id"]):
        admin = models.Admin(
            telegram_user_id=user["id"],
            full_name=user.get("first_name"),
            role="admin",
            orders_enabled=1,
        )
        db.add(admin)
        db.flush()
    if not admin:
        raise HTTPException(404, "Profil topilmadi")
    if payload.full_name is not None:
        admin.full_name = payload.full_name.strip() or admin.full_name
    if payload.phone is not None:
        admin.phone = payload.phone.strip() or None
    if payload.address is not None:
        admin.address = payload.address.strip() or None
    if payload.latitude is not None:
        admin.latitude = str(payload.latitude)
    if payload.longitude is not None:
        admin.longitude = str(payload.longitude)
    if payload.daily_order_limit is not None:
        admin.daily_order_limit = payload.daily_order_limit
        admin.remaining_order_slots = payload.daily_order_limit
    if payload.orders_enabled is not None:
        admin.orders_enabled = int(payload.orders_enabled)
    if payload.channel_id is not None:
        admin.channel_id = payload.channel_id.strip() or None
    db.commit()
    db.refresh(admin)
    return admin


@router.get("", response_model=list[schemas.AdminOut])
def list_admins(db: Session = Depends(get_db), admin=Depends(require_admin)):
    staff_list = db.query(models.Admin).order_by(models.Admin.added_at.asc()).all()
    return [
        {
            "id": staff.id,
            "telegram_user_id": staff.telegram_user_id,
            "full_name": staff.full_name,
            "role": staff.role,
            "protected": is_configured_admin(staff.telegram_user_id),
            "orders_enabled": bool(staff.orders_enabled),
            "phone": staff.phone,
            "address": staff.address,
            "latitude": staff.latitude,
            "longitude": staff.longitude,
            "daily_order_limit": staff.daily_order_limit,
            "remaining_order_slots": staff.remaining_order_slots,
            "channel_id": staff.channel_id,
        }
        for staff in staff_list
    ]


@router.patch("/{admin_id}/orders-enabled", response_model=schemas.AdminOut)
def update_orders_enabled(admin_id: str, payload: dict, db: Session = Depends(get_db), admin=Depends(require_admin)):
    staff = db.query(models.Admin).filter(models.Admin.id == admin_id).first()
    if not staff:
        raise HTTPException(404, "Foydalanuvchi topilmadi")
    if is_configured_admin(staff.telegram_user_id):
        raise HTTPException(400, "Asosiy administrator uchun buyurtma kiritishni o'chirib bo'lmaydi")
    enabled = bool(payload.get("orders_enabled", staff.orders_enabled))
    staff.orders_enabled = int(enabled)
    db.commit()
    db.refresh(staff)
    return staff


@router.post("", response_model=schemas.AdminOut, status_code=201)
def create_admin(payload: schemas.AdminIn, db: Session = Depends(get_db), admin=Depends(require_admin)):
    existing = db.query(models.Admin).filter(
        models.Admin.telegram_user_id == payload.telegram_user_id
    ).first()
    if existing:
        raise HTTPException(409, "Bu Telegram ID allaqachon ro'yxatda")
    seller = models.Admin(
        telegram_user_id=payload.telegram_user_id,
        full_name=payload.full_name,
        role=payload.role,
        daily_order_limit=payload.daily_order_limit,
        remaining_order_slots=payload.daily_order_limit,
        channel_id=(payload.channel_id or "").strip() or None,
        orders_enabled=1,
    )
    db.add(seller)
    db.commit()
    db.refresh(seller)
    return seller


@router.delete("/{telegram_user_id}")
def delete_staff(telegram_user_id: int, db: Session = Depends(get_db), admin=Depends(require_admin)):
    staff = db.query(models.Admin).filter(models.Admin.telegram_user_id == telegram_user_id).first()
    if not staff:
        raise HTTPException(404, "Foydalanuvchi topilmadi")
    if is_configured_admin(telegram_user_id):
        raise HTTPException(400, "Konfiguratsiyadagi asosiy administratorni o'chirib bo'lmaydi")
    db.query(models.Product).filter(models.Product.seller_id == staff.id).update(
        {models.Product.seller_id: None}, synchronize_session=False
    )
    db.query(models.Order).filter(models.Order.seller_id == staff.id).update(
        {models.Order.seller_id: None}, synchronize_session=False
    )
    db.query(models.Order).filter(models.Order.courier_id == staff.id).update(
        {models.Order.courier_id: None}, synchronize_session=False
    )
    db.delete(staff)
    db.commit()
    return {"ok": True}
