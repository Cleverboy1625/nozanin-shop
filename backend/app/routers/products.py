import csv
import io
import uuid
from pathlib import Path
from typing import Optional, List
from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, UploadFile, File, WebSocket, WebSocketDisconnect
from fastapi.responses import Response
from sqlalchemy.orm import Session, joinedload
from sqlalchemy import func
from .. import models, schemas
from ..database import get_db
from ..deps import require_admin, require_seller_or_admin, get_current_user, get_optional_user
from ..config import is_configured_admin
from ..report_service import build_product_snapshot, format_product_post_caption, parse_chat_targets, publish_product_post, send_product_post_data

try:
    from PIL import Image, ImageOps
except ImportError:
    Image = None
    ImageOps = None

# Simple in-memory WebSocket manager for product update broadcasts
_product_ws_connections: dict = {}  # product_id -> set of WebSocket
MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024  # 10 MB


def _register_ws(product_id: str, websocket: WebSocket):
    conns = _product_ws_connections.get(product_id)
    if conns is None:
        conns = set()
        _product_ws_connections[product_id] = conns
    conns.add(websocket)


def _unregister_ws(product_id: str, websocket: WebSocket):
    conns = _product_ws_connections.get(product_id)
    if not conns:
        return
    conns.discard(websocket)
    if not conns:
        _product_ws_connections.pop(product_id, None)


async def _broadcast_product_update(product_id: str, payload: dict):
    conns = list(_product_ws_connections.get(product_id, set()))
    if not conns:
        return
    for ws in conns:
        try:
            await ws.send_json(payload)
        except Exception:
            try:
                await ws.close()
            except Exception:
                pass
            _unregister_ws(product_id, ws)


router = APIRouter(prefix="/api/products", tags=["products"])

SPLIT_CHARS = [",", ";"]


def _split_vals(s: Optional[str]):
    if not s:
        return []
    for ch in SPLIT_CHARS:
        if ch in s:
            return [x.strip() for x in s.split(ch) if x.strip()]
    return [s.strip()]


def _ensure_can_manage_product(product: models.Product, admin: dict, db: Session):
    actor = db.query(models.Admin).filter(models.Admin.telegram_user_id == admin["id"]).first()
    is_superadmin = is_configured_admin(admin["id"]) or (actor and actor.role == "admin")
    if not is_superadmin and (not actor or product.seller_id != actor.id):
        raise HTTPException(403, "Faqat o'zingizning mahsulotingizni tahrirlaysiz")
    return actor, is_superadmin


def product_base_dict(product, db: Session, user=None) -> dict:
    fav = False
    if user:
        fav = db.query(models.Favorite).filter(
            models.Favorite.telegram_user_id == user["id"],
            models.Favorite.product_id == product.id,
        ).first() is not None
    return {
        "id": product.id,
        "name": product.name,
        "category": product.category,
        "emoji": product.emoji,
        "description": product.description,
        "image_url": product.image_url,
        "seller_id": product.seller_id,
        "variants": product.variants,
        "rating": round(db.query(func.avg(models.ProductRating.stars)).filter(
            models.ProductRating.product_id == product.id
        ).scalar() or 0, 1),
        "rating_count": db.query(models.ProductRating).filter(
            models.ProductRating.product_id == product.id
        ).count(),
        "is_favorite": fav,
    }


@router.get("", response_model=List[schemas.ProductOut])
def list_products(
    category: Optional[str] = None,
    min_price: Optional[int] = None,
    max_price: Optional[int] = None,
    sizes: Optional[str] = None,
    colors: Optional[str] = None,
    in_stock: Optional[bool] = None,
    sort: Optional[str] = None,
    db: Session = Depends(get_db),
):
    q = db.query(models.Product)
    if category and category != "hammasi":
        q = q.filter(models.Product.category == category)

    products = q.options(joinedload(models.Product.variants)).order_by(models.Product.created_at.desc()).all()

    size_list = set(_split_vals(sizes))
    color_list = set(_split_vals(colors))

    def price_ok(p):
        if min_price is None and max_price is None:
            return True
        prices = [v.price for v in p.variants]
        if not prices:
            return False
        return (min_price is None or any(pr >= min_price for pr in prices)) and \
               (max_price is None or any(pr <= max_price for pr in prices))

    def size_ok(p):
        if not size_list:
            return True
        return any(v.label in size_list for v in p.variants)

    def color_ok(p):
        if not color_list:
            return True
        return any(v.color in color_list for v in p.variants if v.color)

    def stock_ok(p):
        if in_stock is None:
            return True
        has = any(v.stock_qty > 0 for v in p.variants)
        return has if in_stock else not has

    filtered = [p for p in products if price_ok(p) and size_ok(p) and color_ok(p) and stock_ok(p)]

    if sort == "cheap":
        filtered.sort(key=lambda p: min((v.price for v in p.variants), default=0))
    elif sort == "popular":
        def popularity(p):
            cnt = db.query(models.ProductRating).filter(models.ProductRating.product_id == p.id).count()
            avg = db.query(func.avg(models.ProductRating.stars)).filter(
                models.ProductRating.product_id == p.id
            ).scalar() or 0
            return (cnt, avg)
        filtered.sort(key=popularity, reverse=True)

    return [product_base_dict(p, db) for p in filtered]


@router.get("/export/csv")
def export_products_csv(db: Session = Depends(get_db), _admin=Depends(require_admin)):
    products = (
        db.query(models.Product)
        .options(joinedload(models.Product.variants), joinedload(models.Product.seller))
        .order_by(models.Product.created_at.desc())
        .all()
    )
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(["Mahsulot ID", "Nomi", "Kategoriya", "Sotuvchi", "Variant", "Rang", "Narx (so'm)", "Eski narx", "Zaxira (dona)"])
    for p in products:
        seller_name = p.seller.full_name if p.seller and p.seller.full_name else ""
        for v in p.variants:
            writer.writerow([p.id[:8], p.name, p.category, seller_name, v.label, v.color or "", v.price, v.old_price or "", v.stock_qty])
    csv_bytes = ("\ufeff" + buf.getvalue()).encode("utf-8")
    return Response(
        content=csv_bytes,
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="ombor-qoldigi.csv"'},
    )


@router.get("/{product_id}", response_model=schemas.ProductDetailOut)
def get_product_detail(product_id: str, db: Session = Depends(get_db), user: Optional[dict] = Depends(get_optional_user)):
    product = db.query(models.Product).options(
        joinedload(models.Product.variants),
        joinedload(models.Product.images),
        joinedload(models.Product.reviews),
    ).filter(models.Product.id == product_id).first()
    if not product:
        raise HTTPException(404, "Mahsulot topilmadi")

    fav = False
    if user:
        db.add(models.AnalyticsEvent(
            telegram_user_id=user["id"], event_type="view", product_id=product.id,
        ))
        db.commit()
        fav = db.query(models.Favorite).filter(
            models.Favorite.telegram_user_id == user["id"],
            models.Favorite.product_id == product.id,
        ).first() is not None

    views_count = db.query(func.count(models.AnalyticsEvent.id)).filter(
        models.AnalyticsEvent.event_type == "view",
        models.AnalyticsEvent.product_id == product.id,
    ).scalar() or 0
    in_cart_count = db.query(func.count(models.AnalyticsEvent.id)).filter(
        models.AnalyticsEvent.event_type == "add_to_cart",
        models.AnalyticsEvent.product_id == product.id,
    ).scalar() or 0

    size_guide = db.query(models.ProductSizeGuide).filter(
        models.ProductSizeGuide.product_id == product.id
    ).first()

    return {
        "id": product.id,
        "name": product.name,
        "category": product.category,
        "emoji": product.emoji,
        "description": product.description,
        "image_url": product.image_url,
        "seller_id": product.seller_id,
        "variants": product.variants,
        "rating": round(db.query(func.avg(models.ProductRating.stars)).filter(
            models.ProductRating.product_id == product.id
        ).scalar() or 0, 1),
        "rating_count": db.query(models.ProductRating).filter(
            models.ProductRating.product_id == product.id
        ).count(),
        "images": product.images,
        "size_guide": size_guide.content if size_guide else None,
        "reviews": product.reviews,
        "is_favorite": fav,
        "views_count": views_count,
        "in_cart_count": in_cart_count,
    }


@router.post("/{product_id}/rating", response_model=schemas.RatingOut)
def rate_product(
    product_id: str,
    payload: schemas.RatingIn,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    user=Depends(get_current_user),
):
    product = db.get(models.Product, product_id)
    if not product:
        raise HTTPException(404, "Mahsulot topilmadi")
    rating = db.query(models.ProductRating).filter(
        models.ProductRating.product_id == product_id,
        models.ProductRating.telegram_user_id == user["id"],
    ).first()
    if rating:
        rating.stars = payload.stars
    else:
        db.add(models.ProductRating(product_id=product_id, telegram_user_id=user["id"], stars=payload.stars))
    db.commit()
    values = db.query(func.avg(models.ProductRating.stars), func.count(models.ProductRating.id)).filter(
        models.ProductRating.product_id == product_id
    ).one()
    result = {"product_id": product_id, "rating": round(values[0] or 0, 1), "rating_count": values[1], "user_stars": payload.stars}
    background_tasks.add_task(_broadcast_product_update, product_id, {"type": "rating", "data": result})
    return result


@router.post("/{product_id}/reviews", response_model=schemas.ReviewOut, status_code=201)
def create_review(
    product_id: str,
    payload: schemas.ReviewIn,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    user=Depends(get_current_user),
):
    product = db.get(models.Product, product_id)
    if not product:
        raise HTTPException(404, "Mahsulot topilmadi")
    name = payload.author_name or user.get("first_name") or f"Foydalanuvchi {user['id']}"
    existing = db.query(models.ProductReview).filter(
        models.ProductReview.product_id == product_id,
        models.ProductReview.telegram_user_id == user["id"],
    ).first()
    if existing:
        existing.text = payload.text
        existing.author_name = name
        db.commit()
        db.refresh(existing)
        background_tasks.add_task(_broadcast_product_update, product_id, {"type": "review", "data": {"id": existing.id}})
        return existing
    review = models.ProductReview(
        product_id=product_id,
        telegram_user_id=user["id"],
        author_name=name,
        text=payload.text,
    )
    db.add(review)
    db.commit()
    db.refresh(review)
    background_tasks.add_task(_broadcast_product_update, product_id, {"type": "review", "data": {"id": review.id}})
    return review


@router.get("/{product_id}/reviews", response_model=List[schemas.ReviewOut])
def list_reviews(product_id: str, db: Session = Depends(get_db)):
    product = db.get(models.Product, product_id)
    if not product:
        raise HTTPException(404, "Mahsulot topilmadi")
    return db.query(models.ProductReview).filter(
        models.ProductReview.product_id == product_id
    ).order_by(models.ProductReview.created_at.desc()).all()


@router.websocket("/ws/products/{product_id}")
async def product_ws(websocket: WebSocket, product_id: str):
    await websocket.accept()
    _register_ws(product_id, websocket)
    try:
        while True:
            data = await websocket.receive_text()
            if data == "ping":
                await websocket.send_text("pong")
    except WebSocketDisconnect:
        _unregister_ws(product_id, websocket)
    except Exception:
        _unregister_ws(product_id, websocket)
        try:
            await websocket.close()
        except Exception:
            pass


@router.post("", response_model=schemas.ProductOut)
def create_product(
    payload: schemas.ProductIn,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    admin=Depends(require_seller_or_admin),
):
    if not payload.variants:
        raise HTTPException(400, "Kamida bitta variant kerak")
    actor = db.query(models.Admin).filter(models.Admin.telegram_user_id == admin["id"]).first()
    can_assign = is_configured_admin(admin["id"]) or (actor and actor.role == "admin")
    seller_id = payload.seller_id if can_assign else (actor.id if actor and actor.role == "seller" else None)
    if seller_id and not db.query(models.Admin.id).filter(models.Admin.id == seller_id).first():
        raise HTTPException(400, "Sotuvchi topilmadi")
    product = models.Product(
        name=payload.name,
        category=payload.category,
        emoji=payload.emoji or "👗",
        description=payload.description or "",
        image_url=payload.image_url,
        seller_id=seller_id,
    )
    db.add(product)
    db.flush()
    for v in payload.variants:
        db.add(models.Variant(
            product_id=product.id,
            label=v.label,
            color=v.color,
            image_url=v.image_url,
            price=v.price,
            old_price=v.old_price if v.old_price and v.old_price > v.price else None,
            stock_qty=v.stock_qty,
        ))
    db.commit()
    db.refresh(product)
    if payload.publish_to_channel:
        snapshot = build_product_snapshot(
            product,
            db=db,
            actor_telegram_id=admin["id"],
            post_style=payload.post_style,
        )
        if snapshot.get("chat_ids"):
            background_tasks.add_task(send_product_post_data, snapshot)
    return product


@router.get("/{product_id}/post-preview", response_model=schemas.ProductPostPreviewOut)
def preview_product_post(
    product_id: str,
    style: str = "sales",
    db: Session = Depends(get_db),
    admin=Depends(require_seller_or_admin),
):
    product = (
        db.query(models.Product)
        .options(joinedload(models.Product.variants))
        .filter(models.Product.id == product_id)
        .first()
    )
    if not product:
        raise HTTPException(404, "Mahsulot topilmadi")
    _ensure_can_manage_product(product, admin, db)
    chosen_style = style if style in {"sales", "premium", "minimal"} else "sales"
    snapshot = build_product_snapshot(product, db=db, actor_telegram_id=admin["id"], post_style=chosen_style)
    return {
        "product_id": product.id,
        "style": chosen_style,
        "caption": format_product_post_caption(snapshot, style=chosen_style),
        "targets": snapshot.get("chat_ids") or [],
        "image_url": product.image_url,
    }


@router.post("/{product_id}/publish", response_model=schemas.ProductPublishOut)
def publish_product_to_channel(
    product_id: str,
    payload: Optional[dict] = None,
    db: Session = Depends(get_db),
    admin=Depends(require_seller_or_admin),
):
    product = (
        db.query(models.Product)
        .options(joinedload(models.Product.variants))
        .filter(models.Product.id == product_id)
        .first()
    )
    if not product:
        raise HTTPException(404, "Mahsulot topilmadi")
    _ensure_can_manage_product(product, admin, db)
    body = payload if isinstance(payload, dict) else {}
    chosen_style = body.get("style") if body.get("style") in {"sales", "premium", "minimal"} else "sales"
    custom_caption = body.get("caption") if isinstance(body.get("caption"), str) else None
    snapshot = build_product_snapshot(product, db=db, actor_telegram_id=admin["id"], post_style=chosen_style)
    override_channel = body.get("channel_id")
    custom_targets = parse_chat_targets(override_channel) if override_channel else None
    result = publish_product_post(snapshot, chat_ids=custom_targets, style=chosen_style, custom_caption=custom_caption)
    return result


@router.post("/{product_id}/images", response_model=schemas.ProductImageOut)
def add_product_image(
    product_id: str,
    payload: schemas.ProductImageIn,
    db: Session = Depends(get_db),
    admin=Depends(require_seller_or_admin),
):
    product = db.get(models.Product, product_id)
    if not product:
        raise HTTPException(404, "Mahsulot topilmadi")
    _ensure_can_manage_product(product, admin, db)
    image = models.ProductImage(product_id=product_id, url=payload.url, position=payload.position or 0)
    db.add(image)
    db.commit()
    db.refresh(image)
    return image


@router.delete("/{product_id}/images/{image_id}")
def delete_product_image(
    product_id: str,
    image_id: str,
    db: Session = Depends(get_db),
    admin=Depends(require_seller_or_admin),
):
    product = db.get(models.Product, product_id)
    if not product:
        raise HTTPException(404, "Mahsulot topilmadi")
    _ensure_can_manage_product(product, admin, db)
    image = db.query(models.ProductImage).filter(
        models.ProductImage.id == image_id,
        models.ProductImage.product_id == product_id,
    ).first()
    if not image:
        raise HTTPException(404, "Qo'shimcha rasm topilmadi")
    db.delete(image)
    db.commit()
    return {"ok": True}


@router.post("/{product_id}/size-guide")
def set_size_guide(
    product_id: str,
    payload: schemas.ProductSizeGuideIn,
    db: Session = Depends(get_db),
    admin=Depends(require_seller_or_admin),
):
    product = db.get(models.Product, product_id)
    if not product:
        raise HTTPException(404, "Mahsulot topilmadi")
    _ensure_can_manage_product(product, admin, db)
    guide = db.query(models.ProductSizeGuide).filter(
        models.ProductSizeGuide.product_id == product_id
    ).first()
    if guide:
        guide.content = payload.content
    else:
        guide = models.ProductSizeGuide(product_id=product_id, content=payload.content)
        db.add(guide)
    db.commit()
    return {"ok": True, "size_guide": payload.content}


@router.post("/upload-image")
async def upload_image(file: UploadFile = File(...), db: Session = Depends(get_db), admin=Depends(require_seller_or_admin)):
    if not file.content_type or not file.content_type.startswith("image/") or file.content_type == "image/svg+xml":
        raise HTTPException(400, "Faqat rasm (JPG, PNG, WEBP, GIF) yuklash mumkin")

    frontend_candidates = (
        Path(__file__).resolve().parents[2] / "frontend",
        Path(__file__).resolve().parents[3] / "frontend",
    )
    frontend_dir = next((path for path in frontend_candidates if path.is_dir()), None)
    if not frontend_dir:
        raise HTTPException(500, "frontend papka topilmadi")

    content = await file.read()
    if len(content) == 0:
        raise HTTPException(400, "Rasm fayli bo'sh")
    if len(content) > MAX_IMAGE_UPLOAD_BYTES:
        raise HTTPException(413, "Rasm hajmi 10 MB dan oshmasligi kerak")

    img_dir = frontend_dir / "product-images"
    img_dir.mkdir(parents=True, exist_ok=True)

    # Optimize images automatically to WebP (max 1400px) when Pillow is available
    if Image is not None:
        try:
            with Image.open(io.BytesIO(content)) as img:
                img = ImageOps.exif_transpose(img)
                if img.mode not in ("RGB", "RGBA"):
                    img = img.convert("RGBA" if "transparency" in img.info else "RGB")
                img.thumbnail((1400, 1400), Image.Resampling.LANCZOS)
                out_buf = io.BytesIO()
                img.save(out_buf, format="WEBP", quality=82, method=6)
                filename = f"{uuid.uuid4().hex}.webp"
                dest = img_dir / filename
                dest.write_bytes(out_buf.getvalue())
                return {
                    "ok": True,
                    "url": f"/product-images/{filename}",
                    "format": "webp",
                    "original_bytes": len(content),
                    "optimized_bytes": out_buf.tell(),
                }
        except Exception:
            raise HTTPException(400, "Rasm fayli buzilgan yoki qo'llab-quvvatlanmaydi")

    ext = Path(file.filename or "image.jpg").suffix.lower()
    if ext not in {".jpg", ".jpeg", ".png", ".gif", ".webp"}:
        ext = ".jpg"
    filename = f"{uuid.uuid4().hex}{ext}"
    dest = img_dir / filename
    dest.write_bytes(content)

    return {"ok": True, "url": f"/product-images/{filename}"}


@router.put("/{product_id}", response_model=schemas.ProductOut)
def update_product(
    product_id: str,
    payload: schemas.ProductIn,
    db: Session = Depends(get_db),
    admin=Depends(require_seller_or_admin),
):
    if not payload.variants:
        raise HTTPException(400, "Kamida bitta variant kerak")
    product = db.get(models.Product, product_id)
    if not product:
        raise HTTPException(404, "Mahsulot topilmadi")
    _, is_superadmin = _ensure_can_manage_product(product, admin, db)
    product.name = payload.name
    product.category = payload.category
    product.emoji = payload.emoji or "👗"
    product.description = payload.description or ""
    product.image_url = payload.image_url
    if is_superadmin:
        if payload.seller_id and not db.query(models.Admin.id).filter(models.Admin.id == payload.seller_id).first():
            raise HTTPException(400, "Sotuvchi topilmadi")
        product.seller_id = payload.seller_id

    old_variant_ids = [v.id for v in product.variants]
    if old_variant_ids:
        db.query(models.OrderItem).filter(models.OrderItem.variant_id.in_(old_variant_ids)).update(
            {models.OrderItem.variant_id: None}, synchronize_session=False
        )
        db.query(models.CartItem).filter(models.CartItem.variant_id.in_(old_variant_ids)).delete(
            synchronize_session=False
        )
    db.query(models.Variant).filter(models.Variant.product_id == product_id).delete(synchronize_session=False)
    for v in payload.variants:
        db.add(models.Variant(
            product_id=product.id,
            label=v.label,
            color=v.color,
            image_url=v.image_url,
            price=v.price,
            old_price=v.old_price if v.old_price and v.old_price > v.price else None,
            stock_qty=v.stock_qty,
        ))
    db.commit()
    db.refresh(product)
    return product


@router.delete("/{product_id}")
def delete_product(product_id: str, db: Session = Depends(get_db), admin=Depends(require_admin)):
    product = db.get(models.Product, product_id)
    if not product:
        raise HTTPException(404, "Mahsulot topilmadi")
    # Buyurtma tarixi saqlanadi, faqat endi mavjud bo'lmagan variantga havola uziladi.
    variant_ids = [variant.id for variant in product.variants]
    if variant_ids:
        db.query(models.OrderItem).filter(models.OrderItem.variant_id.in_(variant_ids)).update(
            {models.OrderItem.variant_id: None}, synchronize_session=False
        )
    db.query(models.Favorite).filter(models.Favorite.product_id == product_id).delete(synchronize_session=False)
    db.query(models.CartItem).filter(models.CartItem.product_id == product_id).delete(synchronize_session=False)
    db.query(models.AnalyticsEvent).filter(models.AnalyticsEvent.product_id == product_id).delete(synchronize_session=False)
    db.delete(product)
    db.commit()
    return {"ok": True}
