from contextlib import asynccontextmanager
from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from pathlib import Path
import asyncio
import logging
from apscheduler.schedulers.background import BackgroundScheduler
from apscheduler.triggers.cron import CronTrigger

from .database import Base, engine, SessionLocal
from . import models
from .config import settings, get_admin_ids_from_env, is_valid_bot_token, has_configured_webapp_url
from .report_service import (
    send_daily_report_to_admins,
    send_courier_plans,
    reset_daily_order_capacity,
    send_abandoned_cart_reminders,
)
from .routers import (
    products,
    orders,
    stats,
    admins,
    favorites,
    promos,
    analytics,
    cart,
    notifications,
    loyalty,
    search,
    content,
    settings as settings_router,
    users as users_router,
    auth as auth_router,
)
from bot.bot import bot, dp
from aiogram.types import Update
from seed_products import seed as seed_products

logger = logging.getLogger(__name__)
scheduler = BackgroundScheduler(timezone=settings.TIMEZONE)
_INITIALIZED = False
_bot_polling_task = None


def table_exists(table_name: str) -> bool:
    if engine.dialect.name != "sqlite":
        return True
    with engine.begin() as connection:
        row = connection.exec_driver_sql(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
            (table_name,),
        ).fetchone()
        return row is not None


def seed_admins():
    if not table_exists("admins"):
        return
    db = SessionLocal()
    try:
        for tid in get_admin_ids_from_env():
            exists = db.query(models.Admin).filter(models.Admin.telegram_user_id == tid).first()
            if not exists:
                db.add(models.Admin(telegram_user_id=tid, full_name=None, role="admin"))
            elif exists.role != "admin":
                exists.role = "admin"
        db.commit()
    finally:
        db.close()


def seed_content():
    if not table_exists("categories"):
        return
    db = SessionLocal()
    try:
        defaults = [
            ("Kiyimlar", "kiyim", "👗"),
            ("Parfyum", "parfyum", "🌸"),
            ("Aksessuarlar", "aksessuar", "👜"),
            ("Poyabzal", "poyabzal", "👠"),
            ("Kosmetika", "kosmetika", "💄"),
            ("Uy uchun", "uy", "🏡"),
            ("Yangi kelganlar", "yangi", "✨"),
        ]
        for name, slug, icon in defaults:
            if not db.query(models.Category).filter(models.Category.slug == slug).first():
                db.add(models.Category(name=name, slug=slug, icon=icon))
        if not db.query(models.HeroBanner).filter(models.HeroBanner.active == 1).first():
            db.add(models.HeroBanner(title="Yangi uslub, yangi kayfiyat", subtitle="Sevimli kiyim va iforlarni bir joydan tanlang."))
        db.commit()
    finally:
        db.close()


def scheduled_daily_report():
    db = SessionLocal()
    try:
        send_daily_report_to_admins(db)
    finally:
        db.close()


def scheduled_courier_plans():
    db = SessionLocal()
    try:
        send_courier_plans(db)
    finally:
        db.close()


def scheduled_capacity_reset():
    db = SessionLocal()
    try:
        reset_daily_order_capacity(db)
    finally:
        db.close()


def scheduled_abandoned_cart_reminders():
    db = SessionLocal()
    try:
        send_abandoned_cart_reminders(db, idle_minutes=120)
    finally:
        db.close()


def ensure_table_columns(table_name: str, column_defs):
    dialect = engine.dialect.name
    if dialect == "sqlite":
        with engine.begin() as connection:
            exists = connection.exec_driver_sql(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
                (table_name,),
            ).fetchone()
            if not exists:
                return
            existing_columns = {row[1] for row in connection.exec_driver_sql(f"PRAGMA table_info({table_name})")}
            for column_name, column_type in column_defs:
                if column_name not in existing_columns:
                    connection.exec_driver_sql(
                        f"ALTER TABLE {table_name} ADD COLUMN {column_name} {column_type}"
                    )
    elif dialect == "postgresql":
        with engine.begin() as connection:
            for column_name, column_type in column_defs:
                pg_type = column_type.replace("DATETIME", "TIMESTAMP")
                connection.exec_driver_sql(
                    f"ALTER TABLE {table_name} ADD COLUMN IF NOT EXISTS {column_name} {pg_type}"
                )


def migrate_legacy_schema():
    ensure_table_columns(
        "admins",
        [
            ("role", "VARCHAR NOT NULL DEFAULT 'seller'"),
            ("orders_enabled", "INTEGER NOT NULL DEFAULT 1"),
            ("phone", "VARCHAR"),
            ("address", "TEXT"),
            ("latitude", "VARCHAR"),
            ("longitude", "VARCHAR"),
            ("daily_order_limit", "INTEGER NOT NULL DEFAULT 0"),
            ("remaining_order_slots", "INTEGER NOT NULL DEFAULT 0"),
            ("channel_id", "VARCHAR"),
        ],
    )
    ensure_table_columns("products", [("seller_id", "VARCHAR")])
    ensure_table_columns(
        "orders",
        [
            ("seller_id", "VARCHAR"),
            ("courier_id", "VARCHAR"),
            ("delivery_latitude", "VARCHAR"),
            ("delivery_longitude", "VARCHAR"),
            ("courier_collected_at", "DATETIME"),
            ("customer_confirmed_at", "DATETIME"),
        ],
    )
    ensure_table_columns("categories", [("active", "INTEGER NOT NULL DEFAULT 1")])
    ensure_table_columns(
        "variants",
        [
            ("old_price", "INTEGER"),
            ("image_url", "VARCHAR"),
        ],
    )
    ensure_table_columns("cart_items", [("reminded_at", "DATETIME")])
    ensure_table_columns("shop_users", [("language", "VARCHAR NOT NULL DEFAULT 'uz'")])
    ensure_table_columns("store_settings", [("channel_id", "VARCHAR NOT NULL DEFAULT ''")])


def initialize_app():
    global _INITIALIZED
    if _INITIALIZED:
        return

    Base.metadata.create_all(bind=engine)
    migrate_legacy_schema()
    seed_products()
    seed_admins()
    seed_content()
    if not scheduler.running:
        scheduler.add_job(
            scheduled_daily_report,
            CronTrigger(hour=settings.DAILY_REPORT_HOUR, minute=settings.DAILY_REPORT_MINUTE),
            id="daily_report",
            replace_existing=True,
        )
        scheduler.add_job(scheduled_courier_plans, CronTrigger(hour=12, minute=0), id="courier_plans_noon", replace_existing=True)
        scheduler.add_job(scheduled_courier_plans, CronTrigger(hour=0, minute=0), id="courier_plans_midnight", replace_existing=True)
        scheduler.add_job(scheduled_capacity_reset, CronTrigger(hour=0, minute=1), id="daily_capacity_reset", replace_existing=True)
        scheduler.add_job(scheduled_abandoned_cart_reminders, CronTrigger(minute="*/30"), id="abandoned_cart_reminders", replace_existing=True)
        scheduler.start()
    _INITIALIZED = True


async def configure_telegram_webhook():
    if not is_valid_bot_token(settings.BOT_TOKEN) or bot is None:
        logger.warning("BOT_TOKEN sozlanmagan yoki noto'g'ri, Telegram webhook o'rnatilmadi")
        return
    if not settings.USE_WEBHOOK:
        logger.info("USE_WEBHOOK=false: Telegram webhook o'rnatilmadi; polling rejimi kutilmoqda")
        return
    if not has_configured_webapp_url():
        logger.warning("WEBAPP_URL haqiqiy HTTPS manzilga sozlanmagan, webhook o'rnatilmadi")
        return
    webhook_url = f"{settings.WEBAPP_URL}/telegram/webhook"
    try:
        await bot.set_webhook(
            webhook_url,
            secret_token=settings.WEBHOOK_SECRET or None,
            drop_pending_updates=True,
        )
        logger.info("Telegram webhook o'rnatildi: %s", webhook_url)
    except Exception:
        logger.exception("Telegram webhook o'rnatilmadi: %s", webhook_url)


@asynccontextmanager
async def lifespan(_: FastAPI):
    global _bot_polling_task
    initialize_app()
    await configure_telegram_webhook()
    try:
        if not settings.USE_WEBHOOK and settings.RUN_EMBEDDED_BOT and is_valid_bot_token(settings.BOT_TOKEN):
            from bot.bot import bot as embedded_bot, dp as embedded_dp
            if embedded_bot is not None:
                async def _start_polling():
                    try:
                        await embedded_bot.delete_webhook(drop_pending_updates=True)
                    except Exception:
                        pass
                    await embedded_dp.start_polling(embedded_bot)
                _bot_polling_task = asyncio.create_task(_start_polling())
                logger.info("Started Telegram polling in background")
    except Exception as e:
        logger.exception("Failed to start bot polling: %s", e)

    try:
        yield
    finally:
        if scheduler.running:
            scheduler.shutdown(wait=False)
        try:
            if _bot_polling_task is not None:
                _bot_polling_task.cancel()
                _bot_polling_task = None
                logger.info("Stopped Telegram polling task")
        except Exception:
            pass


app = FastAPI(title="Mahliyo Shop API", lifespan=lifespan)

origins = [origin.strip() for origin in settings.CORS_ORIGINS.split(",") if origin.strip()] if settings.CORS_ORIGINS != "*" else ["*"]
if not origins:
    origins = ["*"]
app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(products.router)
app.include_router(orders.router)
app.include_router(stats.router)
app.include_router(admins.router)
app.include_router(favorites.router)
app.include_router(promos.router)
app.include_router(analytics.router)
app.include_router(cart.router)
app.include_router(notifications.router)
app.include_router(loyalty.router)
app.include_router(search.router)
app.include_router(content.router)
app.include_router(settings_router.router)
app.include_router(users_router.router)
app.include_router(auth_router.router)


@app.get("/api/health")
def health():
    return {"status": "ok"}


@app.get("/healthz")
def healthz():
    return {"status": "ok"}


@app.post("/telegram/webhook")
async def telegram_webhook(
    request: Request,
    x_telegram_bot_api_secret_token: str = Header(default=""),
):
    if bot is None:
        raise HTTPException(status_code=503, detail="Telegram bot sozlanmagan")
    if settings.WEBHOOK_SECRET and x_telegram_bot_api_secret_token != settings.WEBHOOK_SECRET:
        raise HTTPException(status_code=403, detail="Webhook secret noto'g'ri")
    update = Update.model_validate(await request.json())
    await dp.feed_update(bot, update)
    return {"ok": True}


frontend_candidates = (
    Path(__file__).resolve().parents[1] / "frontend",
    Path(__file__).resolve().parents[2] / "frontend",
)
frontend_dir = next(
    (path for path in frontend_candidates if (path / "index.html").is_file()),
    None,
)
if frontend_dir:
    app.mount("/", StaticFiles(directory=str(frontend_dir), html=True), name="frontend")
