from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from .. import models, schemas
from ..database import get_db
from ..deps import require_admin

router = APIRouter(prefix="/api/settings", tags=["settings"])


def get_or_create_store_settings(db: Session) -> models.StoreSettings:
    row = db.get(models.StoreSettings, "default")
    if not row:
        row = models.StoreSettings(id="default")
        db.add(row)
        db.commit()
        db.refresh(row)
    return row


@router.get("", response_model=schemas.StoreSettingsOut)
def get_settings(db: Session = Depends(get_db)):
    return get_or_create_store_settings(db)


@router.put("", response_model=schemas.StoreSettingsOut)
def update_settings(
    payload: schemas.StoreSettingsIn,
    db: Session = Depends(get_db),
    _admin=Depends(require_admin),
):
    row = get_or_create_store_settings(db)
    for key, value in payload.model_dump().items():
        setattr(row, key, value.strip() if isinstance(value, str) else value)
    db.commit()
    db.refresh(row)
    return row
