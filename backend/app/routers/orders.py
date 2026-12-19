import csv
import io
from datetime import datetime, timedelta, timezone
from typing import List, Optional
from zoneinfo import ZoneInfo
from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import Response
from sqlalchemy import func
from sqlalchemy.orm import Session, joinedload
from .. import models, schemas
from ..database import get_db, SessionLocal
from ..deps import require_admin, require_staff, get_current_user
from ..config import is_configured_admin, settings
from ..auth import verify_session_token
from ..telegram_verify import verify_init_data
from ..report_service import (
    money,
    get_admin_telegram_ids,
    send_telegram_messages_batch,
    format_low_stock_text,
    LOW_STOCK_THRESHOLD,
)
from .promos import calculate_discount
from .settings import get_or_create_store_settings
from .users import upsert_shop_user

# Authenticated notification WebSocket manager: ws -> viewer metadata dict
_notif_ws: dict[WebSocket, dict] = {}


def _register_notif_ws(ws: WebSocket, viewer: dict):
    _notif_ws[ws] = viewer


def _unregister_notif_ws(ws: WebSocket):
    _notif_ws.pop(ws, None)


def _should_receive_event(viewer: dict, payload: dict) -> dict | None:
    """Return personalized payload if viewer is authorized to see this event, else None."""
    ev_type = payload.get("type")
    data = payload.get("data") or {}
    if ev_type == "cart_add":
        if viewer.get("is_superadmin") or viewer.get("role") == "seller" or viewer.get("user_id") == data.get("user_id"):
            return payload
        return None
    if ev_type in {"order_created", "order_status", "order_updated", "order_cancelled"}:
        if viewer.get("is_superadmin"):
            return payload
        if viewer.get("role") == "seller" and viewer.get("admin_id") and data.get("seller_id") == viewer.get("admin_id"):
            return payload
        if viewer.get("role") == "courier" and viewer.get("admin_id") and data.get("courier_id") == viewer.get("admin_id"):
            masked = dict(data)
            masked["customer_address"] = None
            return {"type": ev_type, "data": masked}
        if viewer.get("user_id") == data.get("telegram_user_id"):
            return payload
        return None
    return payload if viewer.get("is_superadmin") else None


async def _broadcast_notification(payload: dict):
    conns = list(_notif_ws.items())
    if not conns:
        return
    for ws, viewer in conns:
        filtered = _should_receive_event(viewer, payload)
        if filtered is None:
            continue
        try:
            await ws.send_json(filtered)
        except Exception:
            try:
                await ws.close()
            except Exception:
                pass
            _unregister_notif_ws(ws)


router = APIRouter(prefix="/api/orders", tags=["orders"])

STATUS_LABELS = {
    "yangi": "Yangi",
    "tayyor": "Tayyorlanmoqda",
    "yolda": "Yo'lda",
    "yetkazildi": "Yetkazildi",
    "bekor": "Bekor qilindi",
}


def _order_dict(order, viewer_admin=None):
    # By default show full order. If viewer_admin is a courier, mask full address for privacy
    customer_address = order.customer_address
    delivery_lat = getattr(order, "delivery_latitude", None)
    delivery_lon = getattr(order, "delivery_longitude", None)
    if viewer_admin and getattr(viewer_admin, "role", None) == "courier":
        if viewer_admin.id == order.courier_id:
            customer_address = None  # hide full textual address
        else:
            customer_address = None
            delivery_lat = None
            delivery_lon = None
    return {
        "id": order.id,
        "telegram_user_id": order.telegram_user_id,
        "customer_name": order.customer_name,
        "customer_phone": order.customer_phone,
        "customer_address": customer_address,
        "delivery_date": order.delivery_date,
        "note": order.note,
        "total": order.total,
        "status": order.status,
        "created_at": order.created_at,
        "items": order.items,
        "status_events": order.status_events,
        "promo_code": order.promotion.code if order.promotion else None,
        "discount_amount": order.promotion.discount_amount if order.promotion else 0,
        "seller_id": order.seller_id,
        "seller_name": order.seller.full_name if order.seller else None,
        "courier_id": order.courier_id,
        "courier_name": order.courier.full_name if order.courier else None,
        "delivery_latitude": delivery_lat,
        "delivery_longitude": delivery_lon,
    }


@router.post("", response_model=schemas.OrderOut)
def create_order(
    payload: schemas.OrderIn,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    user=Depends(get_current_user),
):
    if not payload.items:
        raise HTTPException(400, "Savat bo'sh")

    order_items = []
    total = 0
    low_stock_items = []
    seller_ids = []
    resolved_variants = []

    for it in payload.items:
        variant = (
            db.query(models.Variant)
            .options(joinedload(models.Variant.product))
            .filter(models.Variant.id == it.variant_id)
            .first()
        )
        if not variant:
            raise HTTPException(400, f"Variant topilmadi: {it.variant_id}")
        if it.qty <= 0:
            raise HTTPException(400, "Miqdor noto'g'ri")
        if variant.product and variant.product.seller_id:
            seller = db.query(models.Admin).filter(models.Admin.id == variant.product.seller_id).first()
            if seller and not bool(seller.orders_enabled):
                raise HTTPException(403, f"{seller.full_name or 'Sotuvchi'} uchun buyurtmalar vaqtincha yopiq")
            if seller and seller.id not in seller_ids:
                seller_ids.append(seller.id)
        resolved_variants.append((variant, it.qty))

    if len(seller_ids) > 1:
        raise HTTPException(400, "Savatda turli sotuvchilarning mahsulotlari bor. Iltimos, buyurtmalarni alohida bering.")

    # Check seller daily limit BEFORE mutating stock
    seller = None
    if seller_ids:
        seller = db.query(models.Admin).filter(models.Admin.id == seller_ids[0]).with_for_update().first()
        if seller and seller.daily_order_limit and seller.remaining_order_slots <= 0:
            raise HTTPException(400, f"{seller.full_name or 'Sotuvchi'} uchun kundalik limit tugagan")

    # Deduct variant stock and compute subtotal
    for variant, qty in resolved_variants:
        if variant.stock_qty < qty:
            raise HTTPException(400, f"'{variant.product.name}' ({variant.label}) uchun yetarli zaxira yo'q")
        was_above = variant.stock_qty > LOW_STOCK_THRESHOLD
        variant.stock_qty -= qty
        if was_above and variant.stock_qty <= LOW_STOCK_THRESHOLD:
            low_stock_items.append({
                "product_name": variant.product.name,
                "variant_label": variant.label,
                "stock_qty": variant.stock_qty,
            })
        total += variant.price * qty
        order_items.append(models.OrderItem(
            variant_id=variant.id,
            product_name=variant.product.name,
            variant_label=variant.label,
            color=variant.color,
            price=variant.price,
            qty=qty,
        ))

    # Promo kod qo'llash (katta-kichik harfga bog'liq emas)
    discount_amount = 0
    promo_code_text = None
    if payload.promo_code and payload.promo_code.strip():
        promo = (
            db.query(models.PromoCode)
            .filter(func.lower(models.PromoCode.code) == payload.promo_code.strip().lower())
            .first()
        )
        if not promo or not promo.active:
            raise HTTPException(400, "Promo kod topilmadi yoki faol emas")
        if promo.usage_limit is not None and promo.used_count >= promo.usage_limit:
            raise HTTPException(400, "Promo kod limiti tugagan")
        if promo.expires_at and promo.expires_at < datetime.utcnow():
            raise HTTPException(400, "Promo kod muddati tugagan")
        if total < promo.min_order_total:
            raise HTTPException(400, f"Minimal buyurtma summasi {promo.min_order_total:,} so'm")
        discount_amount = calculate_discount(promo, total)
        promo.used_count += 1
        promo_code_text = promo.code

    final_total = max(0, total - discount_amount)

    order = models.Order(
        telegram_user_id=user["id"],
        customer_name=payload.customer_name,
        customer_phone=payload.customer_phone,
        customer_address=payload.customer_address,
        delivery_date=payload.delivery_date,
        note=payload.note,
        total=final_total,
        status="yangi",
        seller_id=seller_ids[0] if seller_ids else None,
        items=order_items,
        delivery_latitude=str(payload.delivery_latitude) if payload.delivery_latitude is not None else None,
        delivery_longitude=str(payload.delivery_longitude) if payload.delivery_longitude is not None else None,
    )
    db.add(order)
    db.flush()

    tg_messages: list[tuple[int, str]] = []
    if seller and seller.daily_order_limit:
        seller.remaining_order_slots = max(0, seller.remaining_order_slots - 1)
        if seller.remaining_order_slots == 5:
            tg_messages.append((
                seller.telegram_user_id,
                f"⚠️ Sizning kundalik buyurtma slotlaringiz: {seller.remaining_order_slots}",
            ))

    db.add(models.OrderStatusEvent(order_id=order.id, status="yangi", note="Buyurtma qabul qilindi"))

    if promo_code_text:
        db.add(models.OrderPromotion(
            order_id=order.id, code=promo_code_text, discount_amount=discount_amount,
        ))

    # Save customer contact & delivery info for 1-tap future checkout
    upsert_shop_user(
        db,
        telegram_user_id=user["id"],
        first_name=payload.customer_name or user.get("first_name"),
        last_name=user.get("last_name"),
        username=user.get("username"),
        phone=payload.customer_phone,
        saved_address=payload.customer_address,
        saved_latitude=str(payload.delivery_latitude) if payload.delivery_latitude is not None else None,
        saved_longitude=str(payload.delivery_longitude) if payload.delivery_longitude is not None else None,
    )
    # Clear customer's server-side cart on successful checkout
    db.query(models.CartItem).filter(models.CartItem.telegram_user_id == user["id"]).delete(synchronize_session=False)

    db.commit()
    db.refresh(order)

    items_text = "\n".join(f"• {i.product_name} ({i.variant_label}) × {i.qty} — {money(i.price * i.qty)}" for i in order.items)
    discount_line = f"\nAsosiy summa: {money(total)}\nChegirma: -{money(discount_amount)}" if discount_amount else ""
    admin_text = (
        f"🛍 Yangi buyurtma!\n\n"
        f"№ {order.id[:8]}\n"
        f"Mijoz: {order.customer_name}\n"
        f"Telefon: {order.customer_phone}\n"
        f"Manzil: {order.customer_address}\n"
        f"Yetkazish sanasi: {order.delivery_date}\n\n"
        f"{items_text}"
        f"{discount_line}\n\n"
        f"Jami: {money(order.total)}"
    )

    admin_ids = get_admin_telegram_ids(db)
    for aid in admin_ids:
        tg_messages.append((aid, admin_text))
    if order.seller and order.seller.telegram_user_id not in admin_ids:
        tg_messages.append((order.seller.telegram_user_id, admin_text))

    low_stock_text = format_low_stock_text(low_stock_items)
    if low_stock_text:
        for aid in admin_ids:
            tg_messages.append((aid, low_stock_text))

    tg_messages.append((
        user["id"],
        f"✅ Buyurtmangiz qabul qilindi!\n"
        f"Buyurtma raqami: {order.id[:8]}\n"
        f"Yetkazish sanasi: {order.delivery_date}\n"
        f"Summa: {money(order.total)}"
        + (f"\nChegirma: -{money(discount_amount)}" if discount_amount else ""),
    ))

    order_data = _order_dict(order)
    background_tasks.add_task(send_telegram_messages_batch, tg_messages)
    background_tasks.add_task(
        _broadcast_notification,
        {"type": "order_created", "data": order_data},
    )

    return order_data


@router.get("", response_model=List[schemas.OrderOut])
def list_orders(db: Session = Depends(get_db), user=Depends(get_current_user)):
    staff = db.query(models.Admin).filter(models.Admin.telegram_user_id == user["id"]).first()
    is_superadmin = is_configured_admin(user["id"]) or (staff and staff.role == "admin")
    q = db.query(models.Order).options(
        joinedload(models.Order.items),
        joinedload(models.Order.status_events),
        joinedload(models.Order.promotion),
        joinedload(models.Order.seller),
        joinedload(models.Order.courier),
    )
    if not is_superadmin:
        if staff and staff.role == "courier":
            q = q.filter(models.Order.courier_id == staff.id)
        elif staff and staff.role == "seller":
            q = q.filter(models.Order.seller_id == staff.id)
        else:
            q = q.filter(models.Order.telegram_user_id == user["id"])
    orders = q.order_by(models.Order.created_at.desc()).all()
    viewer = None if is_superadmin else staff
    return [_order_dict(o, viewer_admin=viewer) for o in orders]


@router.get("/my", response_model=List[schemas.OrderOut])
def my_orders(db: Session = Depends(get_db), user=Depends(get_current_user)):
    orders = (
        db.query(models.Order)
        .options(
            joinedload(models.Order.items),
            joinedload(models.Order.status_events),
            joinedload(models.Order.promotion),
            joinedload(models.Order.seller),
            joinedload(models.Order.courier),
        )
        .filter(models.Order.telegram_user_id == user["id"])
        .order_by(models.Order.created_at.desc())
        .all()
    )
    return [_order_dict(o) for o in orders]


def build_courier_cash_summary(db: Session, courier: Optional[models.Admin] = None) -> dict:
    local_tz = ZoneInfo(settings.TIMEZONE)
    today = datetime.now(local_tz).date()
    local_start = datetime.combine(today, datetime.min.time(), tzinfo=local_tz)
    start_utc = local_start.astimezone(timezone.utc).replace(tzinfo=None)
    end_utc = (local_start + timedelta(days=1)).astimezone(timezone.utc).replace(tzinfo=None)

    base_q = db.query(models.Order)
    if courier is not None:
        base_q = base_q.filter(models.Order.courier_id == courier.id)
    else:
        base_q = base_q.filter(models.Order.courier_id.isnot(None))

    delivered_orders = base_q.filter(models.Order.status == "yetkazildi").all()
    delivered_today = [
        o for o in delivered_orders
        if start_utc <= (o.customer_confirmed_at or o.created_at) < end_utc
    ]
    active_orders = base_q.filter(models.Order.status.in_(["yangi", "tayyor", "yolda"])).all()

    return {
        "date": today.isoformat(),
        "courier_id": courier.id if courier else None,
        "courier_name": courier.full_name if courier else "Barcha kuryerlar",
        "delivered_today_count": len(delivered_today),
        "cash_collected_today": sum(o.total for o in delivered_today),
        "active_assigned_count": len(active_orders),
        "cash_expected_active": sum(o.total for o in active_orders),
    }


@router.get("/courier/summary", response_model=schemas.CourierSummaryOut)
def courier_cash_summary(
    courier_id: Optional[str] = None,
    db: Session = Depends(get_db),
    user=Depends(require_staff),
):
    staff = db.query(models.Admin).filter(models.Admin.telegram_user_id == user["id"]).first()
    is_superadmin = is_configured_admin(user["id"]) or (staff and staff.role == "admin")
    if staff and staff.role == "courier" and not is_superadmin:
        return build_courier_cash_summary(db, staff)
    if not is_superadmin:
        raise HTTPException(403, "Faqat kuryer yoki administrator ko'ra oladi")
    target = db.get(models.Admin, courier_id) if courier_id else None
    return build_courier_cash_summary(db, target)


@router.get("/export/csv")
def export_orders_csv(db: Session = Depends(get_db), _admin=Depends(require_admin)):
    orders = (
        db.query(models.Order)
        .options(
            joinedload(models.Order.items),
            joinedload(models.Order.promotion),
            joinedload(models.Order.seller),
            joinedload(models.Order.courier),
        )
        .order_by(models.Order.created_at.desc())
        .all()
    )
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow([
        "Buyurtma ID", "Sana", "Mijoz", "Telefon", "Manzil",
        "Yetkazish sanasi", "Holat", "To'lov", "Mahsulotlar",
        "Promo-kod", "Chegirma (so'm)", "Jami (so'm)", "Sotuvchi", "Kuryer",
    ])
    for o in orders:
        items_str = "; ".join(f"{it.product_name} ({it.variant_label}) x{it.qty}" for it in o.items)
        writer.writerow([
            o.id[:8],
            o.created_at.strftime("%Y-%m-%d %H:%M") if o.created_at else "",
            o.customer_name,
            o.customer_phone,
            o.customer_address,
            o.delivery_date.isoformat() if o.delivery_date else "",
            STATUS_LABELS.get(o.status, o.status),
            "Naqd",
            items_str,
            o.promotion.code if o.promotion else "",
            o.promotion.discount_amount if o.promotion else 0,
            o.total,
            o.seller.full_name if o.seller and o.seller.full_name else "",
            o.courier.full_name if o.courier and o.courier.full_name else "",
        ])
    csv_bytes = ("\ufeff" + buf.getvalue()).encode("utf-8")
    return Response(
        content=csv_bytes,
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="buyurtmalar.csv"'},
    )


@router.get("/{order_id}", response_model=schemas.OrderOut)
def get_order(order_id: str, db: Session = Depends(get_db), user=Depends(get_current_user)):
    order = (
        db.query(models.Order)
        .options(
            joinedload(models.Order.items),
            joinedload(models.Order.status_events),
            joinedload(models.Order.promotion),
            joinedload(models.Order.seller),
            joinedload(models.Order.courier),
        )
        .filter(models.Order.id == order_id)
        .first()
    )
    if not order:
        raise HTTPException(404, "Buyurtma topilmadi")
    staff = db.query(models.Admin).filter(models.Admin.telegram_user_id == user["id"]).first()
    is_superadmin = is_configured_admin(user["id"]) or (staff and staff.role == "admin")
    is_owner = staff and (
        (staff.role == "seller" and order.seller_id == staff.id)
        or (staff.role == "courier" and order.courier_id == staff.id)
    )
    if order.telegram_user_id != user["id"] and not is_superadmin and not is_owner:
        raise HTTPException(403, "Bu buyurtma sizga tegishli emas")
    viewer = None if is_superadmin else staff
    return _order_dict(order, viewer_admin=viewer)


@router.post("/{order_id}/send-receipt")
def send_order_receipt(
    order_id: str,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    user=Depends(get_current_user),
):
    order = (
        db.query(models.Order)
        .options(
            joinedload(models.Order.items),
            joinedload(models.Order.promotion),
            joinedload(models.Order.seller),
        )
        .filter(models.Order.id == order_id)
        .first()
    )
    if not order:
        raise HTTPException(404, "Buyurtma topilmadi")
    staff = db.query(models.Admin).filter(models.Admin.telegram_user_id == user["id"]).first()
    is_superadmin = is_configured_admin(user["id"]) or (staff and staff.role == "admin")
    is_owner = staff and staff.role == "seller" and order.seller_id == staff.id
    if order.telegram_user_id != user["id"] and not is_superadmin and not is_owner:
        raise HTTPException(403, "Bu buyurtma chekini ko'rish huquqi yo'q")

    store = get_or_create_store_settings(db)
    items_lines = "\n".join(
        f"• {it.product_name} ({it.variant_label}) × {it.qty} = {money(it.price * it.qty)}"
        for it in order.items
    )
    discount_line = (
        f"\nPromo-kod ({order.promotion.code}): -{money(order.promotion.discount_amount)}"
        if order.promotion and order.promotion.discount_amount
        else ""
    )
    receipt_text = (
        f"🧾 ELEKTRON CHEK — {store.store_name}\n"
        f"━━━━━━━━━━━━━━━━━━━━\n"
        f"Buyurtma: № {order.id[:8]}\n"
        f"Sana: {order.created_at.strftime('%Y-%m-%d %H:%M') if order.created_at else ''}\n"
        f"Holat: {STATUS_LABELS.get(order.status, order.status)}\n"
        f"Mijoz: {order.customer_name} ({order.customer_phone})\n"
        f"Manzil: {order.customer_address}\n"
        f"Yetkazish sanasi: {order.delivery_date}\n"
        f"━━━━━━━━━━━━━━━━━━━━\n"
        f"{items_lines}"
        f"{discount_line}\n"
        f"━━━━━━━━━━━━━━━━━━━━\n"
        f"To'lov turi: 💵 Naqd\n"
        f"JAMI: {money(order.total)}\n\n"
        f"📞 {store.phone} · {store.telegram_username}"
    )
    background_tasks.add_task(send_telegram_messages_batch, [(user["id"], receipt_text)])
    return {"ok": True, "receipt_text": receipt_text}


@router.patch("/{order_id}/courier", response_model=schemas.OrderOut)
def assign_courier(
    order_id: str,
    payload: dict,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    admin=Depends(require_admin),
):
    order = (
        db.query(models.Order)
        .options(
            joinedload(models.Order.items),
            joinedload(models.Order.status_events),
            joinedload(models.Order.promotion),
            joinedload(models.Order.seller),
            joinedload(models.Order.courier),
        )
        .filter(models.Order.id == order_id)
        .first()
    )
    if not order:
        raise HTTPException(404, "Buyurtma topilmadi")
    if order.status in {"yolda", "yetkazildi", "bekor"}:
        raise HTTPException(400, "Bu buyurtmaga kuryer biriktirib bo'lmaydi")
    courier_id = payload.get("courier_id") or None

    # No-op if the same courier is already assigned (prevents leaking daily slots)
    if courier_id == order.courier_id:
        return _order_dict(order)

    tg_messages: list[tuple[int, str]] = []
    courier = None
    if courier_id:
        courier = db.query(models.Admin).filter(models.Admin.id == courier_id).with_for_update().first()
        if not courier or courier.role != "courier":
            raise HTTPException(400, "Kurier topilmadi")
        if courier.daily_order_limit and courier.remaining_order_slots <= 0:
            raise HTTPException(400, f"{courier.full_name or 'Kurier'} uchun kundalik limit tugagan")
        if courier.daily_order_limit:
            courier.remaining_order_slots = max(0, courier.remaining_order_slots - 1)
            if courier.remaining_order_slots == 5:
                tg_messages.append((
                    courier.telegram_user_id,
                    f"⚠️ Kundalik buyurtma slotlaringiz: {courier.remaining_order_slots}",
                ))

    prev_courier_id = order.courier_id
    if prev_courier_id and prev_courier_id != courier_id:
        pc = db.query(models.Admin).filter(models.Admin.id == prev_courier_id).first()
        if pc and pc.daily_order_limit:
            pc.remaining_order_slots = min(pc.daily_order_limit, pc.remaining_order_slots + 1)

    order.courier_id = courier.id if courier else None
    db.commit()
    db.refresh(order)

    if courier:
        tg_messages.append((
            courier.telegram_user_id,
            f"🛵 Sizga buyurtma biriktirildi: № {order.id[:8]}. Batafsil: /courier",
        ))

    order_data = _order_dict(order)
    if tg_messages:
        background_tasks.add_task(send_telegram_messages_batch, tg_messages)
    background_tasks.add_task(
        _broadcast_notification,
        {"type": "order_updated", "data": order_data},
    )
    return order_data


@router.patch("/{order_id}/status", response_model=schemas.OrderOut)
def update_status(
    order_id: str,
    payload: schemas.StatusUpdate,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    admin=Depends(require_staff),
):
    order = (
        db.query(models.Order)
        .options(
            joinedload(models.Order.items),
            joinedload(models.Order.status_events),
            joinedload(models.Order.promotion),
            joinedload(models.Order.seller),
            joinedload(models.Order.courier),
        )
        .filter(models.Order.id == order_id)
        .first()
    )
    if not order:
        raise HTTPException(404, "Buyurtma topilmadi")
    actor = db.query(models.Admin).filter(models.Admin.telegram_user_id == admin["id"]).first()
    is_superadmin = is_configured_admin(admin["id"]) or (actor and actor.role == "admin")
    if not is_superadmin and (
        not actor
        or (actor.role == "seller" and order.seller_id != actor.id)
        or (actor.role == "courier" and order.courier_id != actor.id)
    ):
        raise HTTPException(403, "Bu buyurtma sizga tegishli emas")
    if payload.status not in STATUS_LABELS:
        raise HTTPException(400, "Noto'g'ri holat")
    if payload.status == "bekor":
        raise HTTPException(400, "Bekor qilish uchun buyurtmani bekor qilish tugmasidan foydalaning")
    if order.status == "bekor":
        raise HTTPException(400, "Bekor qilingan buyurtma holatini o'zgartirib bo'lmaydi")

    order.status = payload.status
    db.add(models.OrderStatusEvent(order_id=order.id, status=payload.status))
    db.commit()
    db.refresh(order)

    tg_messages: list[tuple[int, str]] = []
    if order.status == "yolda":
        tg_messages.append((order.telegram_user_id, f"🚚 Buyurtmangiz yetkazilmoqda: {order.id[:8]}"))
    elif order.status == "yetkazildi":
        tg_messages.append((order.telegram_user_id, f"✅ Buyurtmangiz yetkazildi: {order.id[:8]}"))
        if order.seller and order.seller.telegram_user_id:
            tg_messages.append((order.seller.telegram_user_id, f"✅ Buyurtmangiz yetkazildi: {order.id[:8]}"))
        if order.courier and order.courier.telegram_user_id:
            tg_messages.append((order.courier.telegram_user_id, f"✅ Siz yetkazdingiz: {order.id[:8]}"))
    else:
        tg_messages.append((
            order.telegram_user_id,
            f"ℹ️ Buyurtmangiz holati o'zgardi: {order.id[:8]}\nYangi holat: {STATUS_LABELS[order.status]}",
        ))

    order_data = _order_dict(order, viewer_admin=None if is_superadmin else actor)
    background_tasks.add_task(send_telegram_messages_batch, tg_messages)
    background_tasks.add_task(
        _broadcast_notification,
        {"type": "order_status", "data": _order_dict(order)},
    )
    return order_data


@router.post("/{order_id}/cancel", response_model=schemas.OrderOut)
def cancel_order(
    order_id: str,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    user=Depends(get_current_user),
):
    order = (
        db.query(models.Order)
        .options(
            joinedload(models.Order.items),
            joinedload(models.Order.status_events),
            joinedload(models.Order.promotion),
            joinedload(models.Order.seller),
            joinedload(models.Order.courier),
        )
        .filter(models.Order.id == order_id)
        .first()
    )
    if not order:
        raise HTTPException(404, "Buyurtma topilmadi")
    staff = db.query(models.Admin).filter(models.Admin.telegram_user_id == user["id"]).first()
    is_superadmin = is_configured_admin(user["id"]) or (staff and staff.role == "admin")
    is_order_seller = bool(staff and staff.role == "seller" and order.seller_id == staff.id)
    is_customer = order.telegram_user_id == user["id"]

    if not (is_customer or is_superadmin or is_order_seller):
        raise HTTPException(403, "Bu buyurtmani bekor qilish huquqi yo'q")
    if order.status in {"bekor", "yetkazildi"}:
        raise HTTPException(400, "Bu buyurtmani bekor qilib bo'lmaydi")
    if not is_superadmin and datetime.utcnow() - order.created_at > timedelta(hours=6):
        raise HTTPException(400, "Buyurtmani faqat 6 soat ichida bekor qilish mumkin")

    for item in order.items:
        if item.variant_id:
            variant = db.get(models.Variant, item.variant_id)
            if variant:
                variant.stock_qty += item.qty
    if order.promotion:
        promo = db.query(models.PromoCode).filter(models.PromoCode.code == order.promotion.code).first()
        if promo and promo.used_count > 0:
            promo.used_count -= 1

    if order.seller_id:
        s = db.query(models.Admin).filter(models.Admin.id == order.seller_id).first()
        if s and s.daily_order_limit:
            s.remaining_order_slots = min(s.daily_order_limit, s.remaining_order_slots + 1)
    if order.courier_id:
        c = db.query(models.Admin).filter(models.Admin.id == order.courier_id).first()
        if c and c.daily_order_limit:
            c.remaining_order_slots = min(c.daily_order_limit, c.remaining_order_slots + 1)

    order.status = "bekor"
    db.add(models.OrderStatusEvent(order_id=order.id, status="bekor", note="Buyurtma bekor qilindi"))
    db.commit()
    db.refresh(order)

    cancel_msg = f"❌ Buyurtma bekor qilindi: № {order.id[:8]}"
    recipients = {order.telegram_user_id}
    if order.seller and order.seller.telegram_user_id:
        recipients.add(order.seller.telegram_user_id)
    if order.courier and order.courier.telegram_user_id:
        recipients.add(order.courier.telegram_user_id)
    tg_messages = [(chat_id, cancel_msg) for chat_id in recipients]

    order_data = _order_dict(order)
    background_tasks.add_task(send_telegram_messages_batch, tg_messages)
    background_tasks.add_task(
        _broadcast_notification,
        {"type": "order_cancelled", "data": order_data},
    )
    return order_data


@router.websocket("/ws/notifications")
async def websocket_notifications(ws: WebSocket):
    token = ws.cookies.get("session")
    user = verify_session_token(token) if token else None
    if not user:
        init_data = ws.query_params.get("init_data") or ws.headers.get("x-telegram-init-data") or ""
        user = verify_init_data(init_data)
    if not user or "id" not in user:
        await ws.close(code=4401)
        return

    db = SessionLocal()
    try:
        staff = db.query(models.Admin).filter(models.Admin.telegram_user_id == user["id"]).first()
        is_superadmin = is_configured_admin(user["id"]) or (staff is not None and staff.role == "admin")
        viewer = {
            "user_id": user["id"],
            "is_superadmin": is_superadmin,
            "role": "admin" if is_superadmin else (staff.role if staff else None),
            "admin_id": staff.id if staff else None,
        }
    finally:
        db.close()

    await ws.accept()
    _register_notif_ws(ws, viewer)
    try:
        while True:
            msg = await ws.receive_text()
            if msg == "ping":
                await ws.send_text("pong")
    except WebSocketDisconnect:
        _unregister_notif_ws(ws)
    except Exception:
        _unregister_notif_ws(ws)
        try:
            await ws.close()
        except Exception:
            pass
