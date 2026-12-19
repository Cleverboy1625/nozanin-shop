from typing import List

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from .. import models, schemas
from ..database import get_db
from ..deps import get_current_user

router = APIRouter(prefix="/api/cart", tags=["cart"])


def _cart_item_dict(item: models.CartItem, product: models.Product | None, variant: models.Variant | None) -> dict:
    return {
        "id": item.id,
        "product_id": item.product_id,
        "variant_id": item.variant_id,
        "qty": item.qty,
        "product_name": product.name if product else None,
        "variant_label": variant.label if variant else None,
        "color": variant.color if variant else None,
        "emoji": product.emoji if product else "🛍️",
        "category": product.category if product else None,
        "price": variant.price if variant else (product.variants[0].price if product and product.variants else 0),
        "max_stock": variant.stock_qty if variant else (product.variants[0].stock_qty if product and product.variants else 0),
        "image_url": product.image_url if product else None,
    }


@router.get("", response_model=List[schemas.CartItemOut])
def list_cart(db: Session = Depends(get_db), user=Depends(get_current_user)):
    items = db.query(models.CartItem).filter(models.CartItem.telegram_user_id == user["id"]).all()
    out = []
    for item in items:
        product = db.get(models.Product, item.product_id)
        variant = db.get(models.Variant, item.variant_id) if item.variant_id else None
        if not product or (item.variant_id and not variant):
            continue
        out.append(_cart_item_dict(item, product, variant))
    return out


@router.post("", response_model=schemas.CartItemOut)
def add_cart_item(payload: schemas.CartItemIn, db: Session = Depends(get_db), user=Depends(get_current_user)):
    product = db.get(models.Product, payload.product_id)
    if not product:
        raise HTTPException(404, "Mahsulot topilmadi")

    variant = None
    if payload.variant_id:
        variant = db.get(models.Variant, payload.variant_id)
        if not variant or variant.product_id != product.id:
            raise HTTPException(400, "Variant noto'g'ri")

    existing = db.query(models.CartItem).filter(
        models.CartItem.telegram_user_id == user["id"],
        models.CartItem.product_id == payload.product_id,
        models.CartItem.variant_id == payload.variant_id,
    ).first()
    if existing:
        max_qty = variant.stock_qty if variant else 999
        existing.qty = min(existing.qty + payload.qty, max(1, max_qty))
        existing.reminded_at = None
        db.commit()
        db.refresh(existing)
        return _cart_item_dict(existing, product, variant)

    cart_item = models.CartItem(
        telegram_user_id=user["id"],
        product_id=payload.product_id,
        variant_id=payload.variant_id,
        qty=payload.qty,
    )
    db.add(cart_item)
    db.commit()
    db.refresh(cart_item)
    return _cart_item_dict(cart_item, product, variant)


@router.patch("/{cart_item_id}")
def update_cart_item(cart_item_id: str, payload: schemas.CartItemUpdateIn, db: Session = Depends(get_db), user=Depends(get_current_user)):
    item = db.query(models.CartItem).filter(models.CartItem.id == cart_item_id, models.CartItem.telegram_user_id == user["id"]).first()
    if not item:
        raise HTTPException(404, "Mahsulot savatda topilmadi")
    item.qty = payload.qty
    item.reminded_at = None
    db.commit()
    return {"ok": True}


@router.delete("/{cart_item_id}")
def remove_cart_item(cart_item_id: str, db: Session = Depends(get_db), user=Depends(get_current_user)):
    item = db.query(models.CartItem).filter(models.CartItem.id == cart_item_id, models.CartItem.telegram_user_id == user["id"]).first()
    if not item:
        raise HTTPException(404, "Mahsulot savatda topilmadi")
    db.delete(item)
    db.commit()
    return {"ok": True}


@router.delete("")
def clear_cart(db: Session = Depends(get_db), user=Depends(get_current_user)):
    db.query(models.CartItem).filter(models.CartItem.telegram_user_id == user["id"]).delete()
    db.commit()
    return {"ok": True}
