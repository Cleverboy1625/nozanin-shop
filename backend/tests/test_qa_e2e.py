import asyncio
import hashlib
import hmac
import json
import time
from datetime import date, timedelta
from unittest.mock import AsyncMock, MagicMock, patch
from urllib.parse import quote, urlencode

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app import models, report_service
from app.config import is_valid_bot_token, settings
from app.database import Base, get_db
from app.main import app
from bot import bot as bot_module
from bot.keyboards import shop_keyboard


TEST_BOT_TOKEN = "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ12345"
SUPERADMIN_ID = 900001
SELLER_ID = 900002
COURIER_ID = 900003
CUSTOMER_ID = 900004
OTHER_CUSTOMER_ID = 900005


def make_init_data(user_id: int, first_name: str = "Test", bot_token: str = TEST_BOT_TOKEN) -> str:
    payload = {
        "auth_date": str(int(time.time())),
        "user": json.dumps({"id": user_id, "first_name": first_name, "username": f"user_{user_id}"}),
    }
    data_check_string = "\n".join(f"{k}={v}" for k, v in sorted(payload.items()))
    secret_key = hmac.new(b"WebAppData", bot_token.encode(), hashlib.sha256).digest()
    sig = hmac.new(secret_key, data_check_string.encode(), hashlib.sha256).hexdigest()
    payload["hash"] = sig
    return urlencode(payload)


def auth_headers(user_id: int, first_name: str = "Test") -> dict:
    return {"X-Telegram-Init-Data": make_init_data(user_id, first_name)}


@pytest.fixture()
def qa_env(monkeypatch):
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
    Base.metadata.create_all(bind=engine)

    def override_get_db():
        db = TestingSessionLocal()
        try:
            yield db
        finally:
            db.close()

    monkeypatch.setattr(settings, "BOT_TOKEN", TEST_BOT_TOKEN)
    monkeypatch.setattr(settings, "ADMIN_TELEGRAM_IDS", str(SUPERADMIN_ID))
    monkeypatch.setattr(settings, "USE_WEBHOOK", False)
    monkeypatch.setattr(settings, "RUN_EMBEDDED_BOT", False)
    monkeypatch.setattr(bot_module, "SessionLocal", TestingSessionLocal)

    sent_messages = []

    def fake_send_telegram_message(chat_id, text):
        sent_messages.append((chat_id, text))
        return True

    monkeypatch.setattr("app.report_service.send_telegram_message", fake_send_telegram_message)
    monkeypatch.setattr("bot.bot.send_telegram_message", fake_send_telegram_message)

    app.dependency_overrides[get_db] = override_get_db
    with patch("app.main.initialize_app"), patch("app.main.configure_telegram_webhook", new_callable=AsyncMock):
        with TestClient(app) as client:
            # Seed default admin, seller, courier, category
            db = TestingSessionLocal()
            try:
                admin_row = models.Admin(telegram_user_id=SUPERADMIN_ID, full_name="Super Admin", role="admin")
                seller_row = models.Admin(
                    telegram_user_id=SELLER_ID,
                    full_name="Sotuvchi <Ali>",
                    role="seller",
                    phone="+998901112233",
                    daily_order_limit=5,
                    remaining_order_slots=5,
                )
                courier_row = models.Admin(
                    telegram_user_id=COURIER_ID,
                    full_name="Kuryer Bobur",
                    role="courier",
                    daily_order_limit=3,
                    remaining_order_slots=3,
                )
                cat_row = models.Category(name="Kiyimlar", slug="kiyim", icon="👗", active=1)
                db.add_all([admin_row, seller_row, courier_row, cat_row])
                db.commit()
                db.refresh(seller_row)
                db.refresh(courier_row)
                yield {
                    "client": client,
                    "db_factory": TestingSessionLocal,
                    "seller_id": seller_row.id,
                    "courier_id": courier_row.id,
                    "sent_messages": sent_messages,
                }
            finally:
                db.close()
    app.dependency_overrides.clear()


def test_bot_token_validation():
    assert is_valid_bot_token(TEST_BOT_TOKEN) is True
    assert is_valid_bot_token("") is False
    assert is_valid_bot_token("Tokeningizni shu yerga yozing") is False
    assert is_valid_bot_token("not-a-token") is False


def test_auth_session_login_and_invalid_body(qa_env):
    client = qa_env["client"]
    # Invalid / empty body without header returns 401, not 500
    res_bad = client.post("/api/auth/telegram-login", content=b"not-json")
    assert res_bad.status_code == 401

    # Valid initData sets HttpOnly session cookie
    res_ok = client.post("/api/auth/telegram-login", headers=auth_headers(CUSTOMER_ID, "Madina"))
    assert res_ok.status_code == 200
    assert "session" in res_ok.cookies

    # Cookie works without X-Telegram-Init-Data header
    me = client.get("/api/admins/me")
    assert me.status_code == 200
    assert me.json()["user_id"] == CUSTOMER_ID
    assert me.json()["is_admin"] is False

    # Logout clears cookie
    out = client.post("/api/auth/logout")
    assert out.status_code == 200


def test_rbac_product_crud_favorites_reviews_and_search(qa_env):
    client = qa_env["client"]
    seller_id = qa_env["seller_id"]

    product_payload = {
        "name": "Ipak ko'ylak",
        "category": "kiyim",
        "emoji": "👗",
        "description": "Yozgi nafis ko'ylak",
        "variants": [
            {"label": "S", "color": "#ffffff", "price": 150000, "stock_qty": 10},
            {"label": "M", "color": "#2563eb", "price": 160000, "stock_qty": 4},
        ],
    }

    # Courier CANNOT create products
    res_courier = client.post("/api/products", json=product_payload, headers=auth_headers(COURIER_ID))
    assert res_courier.status_code == 403

    # Seller creates product -> automatically linked to seller_id
    res_create = client.post("/api/products", json=product_payload, headers=auth_headers(SELLER_ID))
    assert res_create.status_code == 200
    product = res_create.json()
    assert product["seller_id"] == seller_id
    product_id = product["id"]

    # Anonymous user can read product details (includes seller_id)
    res_anon = client.get(f"/api/products/{product_id}")
    assert res_anon.status_code == 200
    assert res_anon.json()["seller_id"] == seller_id

    # Authenticated user views, favorites, rates, reviews, and tracks cart event
    assert client.get(f"/api/products/{product_id}", headers=auth_headers(CUSTOMER_ID)).status_code == 200
    assert client.post(f"/api/favorites/{product_id}", headers=auth_headers(CUSTOMER_ID)).status_code == 201

    # GET /api/favorites works cleanly (previously crashed due to missing Favorite.product relationship)
    favs = client.get("/api/favorites", headers=auth_headers(CUSTOMER_ID))
    assert favs.status_code == 200
    assert len(favs.json()) == 1
    assert favs.json()[0]["product"]["id"] == product_id

    # Rate & review (must use BackgroundTasks cleanly)
    r_rate = client.post(
        f"/api/products/{product_id}/rating",
        json={"stars": 5},
        headers=auth_headers(CUSTOMER_ID),
    )
    assert r_rate.status_code == 200
    assert r_rate.json()["rating"] == 5.0

    r_rev = client.post(
        f"/api/products/{product_id}/reviews",
        json={"text": "Juda chiroyli ekan!"},
        headers=auth_headers(CUSTOMER_ID, "Madina"),
    )
    assert r_rev.status_code == 201
    assert r_rev.json()["author_name"] == "Madina"

    # Analytics event + insights
    assert client.post(
        "/api/analytics/event",
        json={"event_type": "add_to_cart", "product_id": product_id},
        headers=auth_headers(CUSTOMER_ID),
    ).status_code == 200
    insights = client.get("/api/analytics/insights", headers=auth_headers(SUPERADMIN_ID))
    assert insights.status_code == 200
    assert insights.json()["total_views"] >= 1
    assert insights.json()["total_add_to_cart"] == 1

    # Search returns unique products (no duplicates per variant)
    search_res = client.get("/api/search/products?q=ipak")
    assert search_res.status_code == 200
    assert len(search_res.json()) == 1
    assert search_res.json()[0]["price"] == 150000

    # Upload rejects SVG (XSS risk)
    svg_res = client.post(
        "/api/products/upload-image",
        files={"file": ("evil.svg", b"<svg></svg>", "image/svg+xml")},
        headers=auth_headers(SELLER_ID),
    )
    assert svg_res.status_code == 400


def test_order_lifecycle_promos_courier_privacy_and_slots(qa_env):
    client = qa_env["client"]
    courier_id = qa_env["courier_id"]
    sent_messages = qa_env["sent_messages"]

    # Create product
    prod = client.post(
        "/api/products",
        json={
            "name": "Atirgul Parfyum",
            "category": "kiyim",
            "variants": [{"label": "50ml", "price": 200000, "stock_qty": 4}],
        },
        headers=auth_headers(SELLER_ID),
    ).json()
    variant_id = prod["variants"][0]["id"]

    # Promo validation rejects >100%
    bad_promo = client.post(
        "/api/promos",
        json={"code": "BAD", "discount_type": "percent", "discount_value": 150},
        headers=auth_headers(SUPERADMIN_ID),
    )
    assert bad_promo.status_code == 422

    # Valid promo (stored uppercase, matched case-insensitively)
    ok_promo = client.post(
        "/api/promos",
        json={"code": "bahor10", "discount_type": "percent", "discount_value": 10, "usage_limit": 5},
        headers=auth_headers(SUPERADMIN_ID),
    )
    assert ok_promo.status_code == 201
    assert ok_promo.json()["code"] == "BAHOR10"

    # Place order with lowercase promo code
    order_res = client.post(
        "/api/orders",
        json={
            "customer_name": "Dilnoza",
            "customer_phone": "+998901234567",
            "customer_address": "Toshkent, Yunusobod 12",
            "delivery_date": (date.today() + timedelta(days=1)).isoformat(),
            "promo_code": "bahor10",
            "delivery_latitude": 41.3111,
            "delivery_longitude": 69.2797,
            "items": [{"variant_id": variant_id, "qty": 2}],
        },
        headers=auth_headers(CUSTOMER_ID, "Dilnoza"),
    )
    assert order_res.status_code == 200
    order = order_res.json()
    assert order["total"] == 360000  # 400000 - 10%
    assert order["discount_amount"] == 40000
    assert order["promo_code"] == "BAHOR10"

    # Low stock alert triggered (4 -> 2 <= 3) and notifications dispatched
    assert any("Ombor zaxirasi kamaymoqda" in msg for _, msg in sent_messages)
    assert any(chat_id == CUSTOMER_ID and "qabul qilindi" in msg for chat_id, msg in sent_messages)

    # Assign courier twice with same courier_id -> must NOT leak daily slots
    assign1 = client.patch(
        f"/api/orders/{order['id']}/courier",
        json={"courier_id": courier_id},
        headers=auth_headers(SUPERADMIN_ID),
    )
    assert assign1.status_code == 200
    assign2 = client.patch(
        f"/api/orders/{order['id']}/courier",
        json={"courier_id": courier_id},
        headers=auth_headers(SUPERADMIN_ID),
    )
    assert assign2.status_code == 200

    db = qa_env["db_factory"]()
    try:
        courier_db = db.get(models.Admin, courier_id)
        assert courier_db.remaining_order_slots == 2  # started at 3, decremented only ONCE
    finally:
        db.close()

    # Courier lists orders -> succeeds (200!) and masks customer_address for privacy
    courier_orders = client.get("/api/orders", headers=auth_headers(COURIER_ID))
    assert courier_orders.status_code == 200
    assert len(courier_orders.json()) == 1
    assert courier_orders.json()[0]["customer_address"] is None
    assert courier_orders.json()[0]["delivery_latitude"] == "41.3111"

    # Updating product variants after order exists succeeds without FK error
    upd = client.put(
        f"/api/products/{prod['id']}",
        json={
            "name": "Atirgul Parfyum Plus",
            "category": "kiyim",
            "variants": [{"label": "100ml", "price": 300000, "stock_qty": 8}],
        },
        headers=auth_headers(SELLER_ID),
    )
    assert upd.status_code == 200

    # Courier or unrelated customer CANNOT cancel order
    assert client.post(f"/api/orders/{order['id']}/cancel", headers=auth_headers(COURIER_ID)).status_code == 403
    assert client.post(f"/api/orders/{order['id']}/cancel", headers=auth_headers(OTHER_CUSTOMER_ID)).status_code == 403

    # Customer cancels order -> restores courier & seller slots and blocks future status changes
    cancel_res = client.post(f"/api/orders/{order['id']}/cancel", headers=auth_headers(CUSTOMER_ID))
    assert cancel_res.status_code == 200
    assert cancel_res.json()["status"] == "bekor"

    status_after_cancel = client.patch(
        f"/api/orders/{order['id']}/status",
        json={"status": "tayyor"},
        headers=auth_headers(SUPERADMIN_ID),
    )
    assert status_after_cancel.status_code == 400

    db = qa_env["db_factory"]()
    try:
        courier_db = db.get(models.Admin, courier_id)
        seller_db = db.get(models.Admin, qa_env["seller_id"])
        assert courier_db.remaining_order_slots == 3
        assert seller_db.remaining_order_slots == 5
    finally:
        db.close()


def test_content_and_stats_today(qa_env):
    client = qa_env["client"]
    cat = client.post(
        "/api/categories",
        json={"name": "Aksessuar", "slug": "aksessuar", "icon": "👜", "active": True},
        headers=auth_headers(SUPERADMIN_ID),
    )
    assert cat.status_code == 201
    hero = client.put(
        "/api/hero",
        json={"title": "Yangi mavsum", "subtitle": "Chegirmalar", "active": True},
        headers=auth_headers(SUPERADMIN_ID),
    )
    assert hero.status_code == 200

    stats = client.get("/api/stats/today", headers=auth_headers(SUPERADMIN_ID))
    assert stats.status_code == 200
    assert "Kunlik hisobot" in stats.json()["report_text"]


def test_telegram_bot_commands_and_delivery_callbacks(qa_env):
    # Role-aware keyboards
    admin_kb = shop_keyboard("https://shop.example.uz", role="admin")
    assert any(btn.callback_data == "menu:admin" for row in admin_kb.inline_keyboard for btn in row)
    courier_kb = shop_keyboard("https://shop.example.uz", role="courier")
    assert any(btn.callback_data == "menu:courier" for row in courier_kb.inline_keyboard for btn in row)

    # Create an order assigned to courier
    db = qa_env["db_factory"]()
    try:
        order = models.Order(
            telegram_user_id=CUSTOMER_ID,
            customer_name="Olima <Test>",
            customer_phone="+998901234567",
            customer_address="Toshkent",
            delivery_date=date.today() + timedelta(days=1),
            total=150000,
            status="tayyor",
            seller_id=qa_env["seller_id"],
            courier_id=qa_env["courier_id"],
            items=[
                models.OrderItem(
                    product_name="Ko'ylak",
                    variant_label="M",
                    price=150000,
                    qty=1,
                )
            ],
        )
        db.add(order)
        db.commit()
        db.refresh(order)
        order_id = order.id
    finally:
        db.close()

    async def run_bot_flow():
        # /start
        start_msg = MagicMock()
        start_msg.chat.id = CUSTOMER_ID
        start_msg.from_user.id = CUSTOMER_ID
        start_msg.from_user.first_name = "Olima <3"
        start_msg.bot = MagicMock()
        start_msg.bot.delete_message = AsyncMock()
        sent = MagicMock(message_id=101)
        start_msg.answer = AsyncMock(return_value=sent)
        await bot_module.cmd_start(start_msg)
        assert start_msg.answer.await_count == 1
        assert "&lt;3" in start_msg.answer.call_args.args[0]

        # /courier shows escaped seller/customer HTML
        courier_msg = MagicMock()
        courier_msg.from_user.id = COURIER_ID
        courier_msg.answer = AsyncMock()
        await bot_module.show_courier_orders(courier_msg)
        assert courier_msg.answer.await_count == 2
        assert "Sotuvchi &lt;Ali&gt;" in courier_msg.answer.call_args_list[0].args[0]
        assert "Olima &lt;Test&gt;" in courier_msg.answer.call_args_list[1].args[0]

        # Courier taps pickup:<order_id>
        pickup_call = MagicMock()
        pickup_call.data = f"pickup:{order_id}"
        pickup_call.from_user.id = COURIER_ID
        pickup_call.bot.send_message = AsyncMock()
        pickup_call.message.edit_reply_markup = AsyncMock()
        pickup_call.answer = AsyncMock()
        await bot_module.courier_pickup(pickup_call)
        pickup_call.bot.send_message.assert_awaited_once()

        # Re-clicking pickup on already 'yolda' order is rejected gracefully
        pickup_call2 = MagicMock()
        pickup_call2.data = f"pickup:{order_id}"
        pickup_call2.from_user.id = COURIER_ID
        pickup_call2.answer = AsyncMock()
        await bot_module.courier_pickup(pickup_call2)
        assert pickup_call2.answer.call_args.kwargs.get("show_alert") is True

        # Customer taps received:<order_id>
        recv_call = MagicMock()
        recv_call.data = f"received:{order_id}"
        recv_call.from_user.id = CUSTOMER_ID
        recv_call.message.edit_text = AsyncMock()
        recv_call.answer = AsyncMock()
        await bot_module.customer_received(recv_call)
        recv_call.message.edit_text.assert_awaited_once()

        # /admin works for superadmin and denies regular customer
        admin_msg = MagicMock()
        admin_msg.from_user.id = SUPERADMIN_ID
        admin_msg.answer = AsyncMock()
        await bot_module.cmd_admin(admin_msg)
        assert "Boshqaruv paneli" in admin_msg.answer.call_args.args[0]

        denied_msg = MagicMock()
        denied_msg.from_user.id = CUSTOMER_ID
        denied_msg.answer = AsyncMock()
        await bot_module.cmd_admin(denied_msg)
        assert "faqat administrator" in denied_msg.answer.call_args.args[0]

    asyncio.run(run_bot_flow())

    db = qa_env["db_factory"]()
    try:
        updated_order = db.get(models.Order, order_id)
        assert updated_order.status == "yetkazildi"
        assert updated_order.courier_collected_at is not None
        assert updated_order.customer_confirmed_at is not None
        # /start registered customer in ShopUser table
        shop_user = db.query(models.ShopUser).filter(models.ShopUser.telegram_user_id == CUSTOMER_ID).first()
        assert shop_user is not None
    finally:
        db.close()


def test_phase1_store_settings_users_broadcast_cart_and_old_price(qa_env, monkeypatch):
    client = qa_env["client"]
    monkeypatch.setattr("app.routers.orders.SessionLocal", qa_env["db_factory"])

    # 1. Store settings GET (public) and PUT (admin only)
    s_default = client.get("/api/settings")
    assert s_default.status_code == 200
    assert s_default.json()["store_name"] == "Mahliyo"

    assert client.put(
        "/api/settings",
        json={"store_name": "Unauthorized"},
        headers=auth_headers(CUSTOMER_ID),
    ).status_code == 403

    s_upd = client.put(
        "/api/settings",
        json={
            "store_name": "Tez Shop",
            "tagline": "Eng tezkor do'kon",
            "city": "Toshkent",
            "delivery_note": "2 soatda yetkazish",
            "phone": "+998 99 777 88 99",
            "telegram_username": "@Tez_ShopBot",
            "address": "Toshkent, Amir Temur 10",
            "work_hours": "08:00 – 22:00",
            "delivery_fee": 15000,
            "free_delivery_from": 200000,
        },
        headers=auth_headers(SUPERADMIN_ID),
    )
    assert s_upd.status_code == 200
    assert s_upd.json()["store_name"] == "Tez Shop"
    assert "+998 99 777 88 99" in bot_module._contact_text()

    # 2. Product with old_price (discount) & server-side cart sync
    prod = client.post(
        "/api/products",
        json={
            "name": "Bahor ko'ylagi",
            "category": "kiyim",
            "variants": [
                {"label": "M", "color": "#ffffff", "price": 150000, "old_price": 200000, "stock_qty": 8},
                {"label": "L", "color": "#ffffff", "price": 150000, "old_price": 140000, "stock_qty": 5},
            ],
        },
        headers=auth_headers(SELLER_ID),
    ).json()
    v_m = next(v for v in prod["variants"] if v["label"] == "M")
    v_l = next(v for v in prod["variants"] if v["label"] == "L")
    assert v_m["old_price"] == 200000
    assert v_l["old_price"] is None  # old_price <= price normalized to None

    cart_add = client.post(
        "/api/cart",
        json={"product_id": prod["id"], "variant_id": v_m["id"], "qty": 2},
        headers=auth_headers(CUSTOMER_ID, "Zarina"),
    )
    assert cart_add.status_code == 200
    assert cart_add.json()["max_stock"] == 8
    cart_id = cart_add.json()["id"]

    assert client.patch(
        f"/api/cart/{cart_id}",
        json={"qty": 3},
        headers=auth_headers(CUSTOMER_ID),
    ).status_code == 200

    # 3. Order auto-saves customer profile & clears server-side cart
    ord_res = client.post(
        "/api/orders",
        json={
            "customer_name": "Zarina",
            "customer_phone": "+998901234567",
            "customer_address": "Toshkent, Mirzo Ulugbek 5",
            "delivery_date": (date.today() + timedelta(days=1)).isoformat(),
            "items": [{"variant_id": v_m["id"], "qty": 1}],
        },
        headers=auth_headers(CUSTOMER_ID, "Zarina"),
    )
    assert ord_res.status_code == 200
    assert client.get("/api/cart", headers=auth_headers(CUSTOMER_ID)).json() == []

    me_prof = client.get("/api/users/me", headers=auth_headers(CUSTOMER_ID, "Zarina"))
    assert me_prof.status_code == 200
    assert me_prof.json()["phone"] == "+998901234567"
    assert me_prof.json()["saved_address"] == "Toshkent, Mirzo Ulugbek 5"
    assert me_prof.json()["orders_count"] == 1
    assert me_prof.json()["total_spent"] == 150000

    # 4. Admin lists users & sends broadcast
    users_list = client.get("/api/users", headers=auth_headers(SUPERADMIN_ID))
    assert users_list.status_code == 200
    assert any(u["telegram_user_id"] == CUSTOMER_ID for u in users_list.json())

    assert client.post(
        "/api/users/broadcast",
        json={"text": "Chegirma!"},
        headers=auth_headers(CUSTOMER_ID),
    ).status_code == 403

    bc = client.post(
        "/api/users/broadcast",
        json={"text": "🔥 Yangi kolleksiya keldi!"},
        headers=auth_headers(SUPERADMIN_ID),
    )
    assert bc.status_code == 200
    assert bc.json()["queued_recipients"] >= 1


def test_websocket_authentication_and_event_scoping(qa_env, monkeypatch):
    client = qa_env["client"]
    monkeypatch.setattr("app.routers.orders.SessionLocal", qa_env["db_factory"])
    from app.routers.orders import _should_receive_event

    # Unauthenticated WS is rejected with close code 4401
    with pytest.raises(Exception):
        with client.websocket_connect("/api/orders/ws/notifications") as ws:
            ws.receive_text()

    # Authenticated WS connects and responds to ping
    init_data = make_init_data(CUSTOMER_ID, "Zarina")
    with client.websocket_connect(f"/api/orders/ws/notifications?init_data={quote(init_data, safe='')}") as ws:
        ws.send_text("ping")
        assert ws.receive_text() == "pong"

    # Scoping checks: unrelated customer cannot see another customer's order; courier gets masked address
    sample_event = {
        "type": "order_created",
        "data": {
            "id": "ord-1",
            "telegram_user_id": CUSTOMER_ID,
            "seller_id": qa_env["seller_id"],
            "courier_id": qa_env["courier_id"],
            "customer_address": "Secret Street 42",
        },
    }
    assert _should_receive_event({"user_id": OTHER_CUSTOMER_ID, "is_superadmin": False, "role": None}, sample_event) is None
    assert _should_receive_event({"user_id": CUSTOMER_ID, "is_superadmin": False, "role": None}, sample_event) is not None
    courier_view = _should_receive_event({"user_id": COURIER_ID, "is_superadmin": False, "role": "courier", "admin_id": qa_env["courier_id"]}, sample_event)
    assert courier_view is not None
    assert courier_view["data"]["customer_address"] is None
    admin_view = _should_receive_event({"user_id": SUPERADMIN_ID, "is_superadmin": True, "role": "admin"}, sample_event)
    assert admin_view["data"]["customer_address"] == "Secret Street 42"


def test_phase2_webp_upload_variant_images_csv_export_and_abandoned_cart_reminders(qa_env):
    import io
    from datetime import datetime, timedelta as td
    from pathlib import Path
    from PIL import Image
    from app.database import _normalize_database_url

    client = qa_env["client"]
    sent_messages = qa_env["sent_messages"]

    # 1. Postgres URL normalization for psycopg3
    assert _normalize_database_url("postgres://u:p@db/n") == "postgresql+psycopg://u:p@db/n"
    assert _normalize_database_url("postgresql://u:p@db/n") == "postgresql+psycopg://u:p@db/n"
    assert _normalize_database_url("sqlite:///./nozanin.db") == "sqlite:///./nozanin.db"

    # 2. Automatic WebP image optimization
    buf = io.BytesIO()
    Image.new("RGB", (1800, 1200), color=(112, 0, 255)).save(buf, format="PNG")
    up = client.post(
        "/api/products/upload-image",
        files={"file": ("photo.png", buf.getvalue(), "image/png")},
        headers=auth_headers(SELLER_ID),
    )
    assert up.status_code == 200
    up_data = up.json()
    assert up_data["url"].endswith(".webp")
    assert up_data["format"] == "webp"
    # Clean up test uploaded file
    uploaded_file = Path(__file__).resolve().parents[2] / "frontend" / up_data["url"].lstrip("/")
    if uploaded_file.is_file():
        uploaded_file.unlink()

    # 3. Variant-specific color image URL
    prod = client.post(
        "/api/products",
        json={
            "name": "Rangli futbolka",
            "category": "kiyim",
            "variants": [
                {"label": "M", "color": "#ffffff", "image_url": "/product-images/white.webp", "price": 120000, "stock_qty": 6},
                {"label": "M", "color": "#2563eb", "image_url": "/product-images/blue.webp", "price": 120000, "stock_qty": 6},
            ],
        },
        headers=auth_headers(SELLER_ID),
    ).json()
    assert prod["variants"][0]["image_url"] == "/product-images/white.webp"
    variant_id = prod["variants"][0]["id"]

    # 4. CSV exports (admin only, UTF-8 BOM, Naqd payment column)
    assert client.get("/api/products/export/csv", headers=auth_headers(CUSTOMER_ID)).status_code == 403
    inv_csv = client.get("/api/products/export/csv", headers=auth_headers(SUPERADMIN_ID))
    assert inv_csv.status_code == 200
    assert inv_csv.content.startswith(b"\xef\xbb\xbf")
    assert "Rangli futbolka" in inv_csv.content.decode("utf-8-sig")

    client.post(
        "/api/orders",
        json={
            "customer_name": "Malika",
            "customer_phone": "+998901234567",
            "customer_address": "Toshkent",
            "delivery_date": (date.today() + timedelta(days=1)).isoformat(),
            "items": [{"variant_id": variant_id, "qty": 1}],
        },
        headers=auth_headers(CUSTOMER_ID, "Malika"),
    )
    ord_csv = client.get("/api/orders/export/csv", headers=auth_headers(SUPERADMIN_ID))
    assert ord_csv.status_code == 200
    decoded_ord = ord_csv.content.decode("utf-8-sig")
    assert "Malika" in decoded_ord
    assert "Naqd" in decoded_ord

    # 5. Abandoned cart reminder (sends once, does not re-spam)
    cart_add = client.post(
        "/api/cart",
        json={"product_id": prod["id"], "variant_id": variant_id, "qty": 2},
        headers=auth_headers(OTHER_CUSTOMER_ID),
    )
    assert cart_add.status_code == 200
    db = qa_env["db_factory"]()
    try:
        ci = db.get(models.CartItem, cart_add.json()["id"])
        ci.updated_at = datetime.utcnow() - td(hours=3)
        db.commit()
    finally:
        db.close()

    r1 = client.post("/api/analytics/remind-abandoned-carts?idle_minutes=120", headers=auth_headers(SUPERADMIN_ID))
    assert r1.status_code == 200
    assert r1.json()["reminded_users"] == 1
    assert any(cid == OTHER_CUSTOMER_ID and "Savatingizda" in txt for cid, txt in sent_messages)

    r2 = client.post("/api/analytics/remind-abandoned-carts?idle_minutes=120", headers=auth_headers(SUPERADMIN_ID))
    assert r2.status_code == 200
    assert r2.json()["reminded_users"] == 0


def test_phase3_i18n_courier_cash_summary_and_electronic_receipt(qa_env):
    client = qa_env["client"]
    courier_id = qa_env["courier_id"]
    sent_messages = qa_env["sent_messages"]

    # 1. Language preference (UZ / RU) via API & Telegram Bot
    assert client.patch(
        "/api/users/me",
        json={"language": "en"},
        headers=auth_headers(CUSTOMER_ID),
    ).status_code == 422

    ru_res = client.patch(
        "/api/users/me",
        json={"language": "ru"},
        headers=auth_headers(CUSTOMER_ID, "Алина"),
    )
    assert ru_res.status_code == 200
    assert ru_res.json()["language"] == "ru"

    ru_kb = shop_keyboard("https://shop.example.uz", role="courier", lang="ru")
    assert any("Открыть магазин" in btn.text for row in ru_kb.inline_keyboard for btn in row)

    async def test_lang_cb():
        call = MagicMock()
        call.data = "lang:ru"
        call.from_user.id = OTHER_CUSTOMER_ID
        call.from_user.first_name = "Иван"
        call.from_user.last_name = None
        call.from_user.username = "ivan"
        call.message.edit_text = AsyncMock()
        call.answer = AsyncMock()
        await bot_module.handle_language_callback(call)
        assert "Здравствуйте" in call.message.edit_text.call_args.args[0]

    asyncio.run(test_lang_cb())
    assert bot_module.get_user_lang(OTHER_CUSTOMER_ID) == "ru"

    # 2. Courier cash summary (delivered today vs active expected cash)
    prod = client.post(
        "/api/products",
        json={
            "name": "Shoyi sharf",
            "category": "kiyim",
            "variants": [{"label": "One", "price": 90000, "stock_qty": 10}],
        },
        headers=auth_headers(SELLER_ID),
    ).json()
    vid = prod["variants"][0]["id"]

    o1 = client.post(
        "/api/orders",
        json={
            "customer_name": "Lola",
            "customer_phone": "+998901234567",
            "customer_address": "Toshkent",
            "delivery_date": (date.today() + timedelta(days=1)).isoformat(),
            "items": [{"variant_id": vid, "qty": 2}],
        },
        headers=auth_headers(CUSTOMER_ID),
    ).json()
    o2 = client.post(
        "/api/orders",
        json={
            "customer_name": "Kamola",
            "customer_phone": "+998901234568",
            "customer_address": "Toshkent 2",
            "delivery_date": (date.today() + timedelta(days=1)).isoformat(),
            "items": [{"variant_id": vid, "qty": 1}],
        },
        headers=auth_headers(CUSTOMER_ID),
    ).json()

    client.patch(f"/api/orders/{o1['id']}/courier", json={"courier_id": courier_id}, headers=auth_headers(SUPERADMIN_ID))
    client.patch(f"/api/orders/{o2['id']}/courier", json={"courier_id": courier_id}, headers=auth_headers(SUPERADMIN_ID))
    client.patch(f"/api/orders/{o1['id']}/status", json={"status": "yetkazildi"}, headers=auth_headers(COURIER_ID))

    assert client.get("/api/orders/courier/summary", headers=auth_headers(CUSTOMER_ID)).status_code == 403
    summary = client.get("/api/orders/courier/summary", headers=auth_headers(COURIER_ID))
    assert summary.status_code == 200
    sdata = summary.json()
    assert sdata["delivered_today_count"] == 1
    assert sdata["cash_collected_today"] == 180000
    assert sdata["active_assigned_count"] == 1
    assert sdata["cash_expected_active"] == 90000

    # 3. Electronic receipt sent to Telegram
    assert client.post(
        f"/api/orders/{o1['id']}/send-receipt",
        headers=auth_headers(OTHER_CUSTOMER_ID),
    ).status_code == 403
    rcpt = client.post(
        f"/api/orders/{o1['id']}/send-receipt",
        headers=auth_headers(CUSTOMER_ID),
    )
    assert rcpt.status_code == 200
    assert "ELEKTRON CHEK" in rcpt.json()["receipt_text"]
    assert "Naqd" in rcpt.json()["receipt_text"]
    assert any(cid == CUSTOMER_ID and "ELEKTRON CHEK" in txt for cid, txt in sent_messages)


def test_product_channel_autopost_and_bot_wizard(qa_env, monkeypatch):
    client = qa_env["client"]
    posted_calls = []

    class FakeResp:
        status_code = 200
        text = '{"ok": true}'

        def json(self):
            return {"ok": True}

    def fake_httpx_post(url, **kwargs):
        posted_calls.append((url, kwargs))
        return FakeResp()

    monkeypatch.setattr(report_service.httpx, "post", fake_httpx_post)

    # 1. Seller configures their own channel via profile API (t.me URL auto-normalized to @handle)
    prof = client.patch(
        "/api/admins/profile",
        json={"channel_id": "https://t.me/sotuvchi_kanali"},
        headers=auth_headers(SELLER_ID),
    )
    assert prof.status_code == 200
    assert prof.json()["channel_id"] == "https://t.me/sotuvchi_kanali"

    # 2. Admin sets store channel via /api/settings
    cur_settings = client.get("/api/settings").json()
    cur_settings["channel_id"] = "-1001999888777"
    cur_settings["telegram_username"] = "@Tez_ShopBot"
    cur_settings.pop("id", None)
    assert client.put("/api/settings", json=cur_settings, headers=auth_headers(SUPERADMIN_ID)).status_code == 200

    # 3. Creating a product auto-publishes formatted HTML post with discount & deep-link button
    prod = client.post(
        "/api/products",
        json={
            "name": "Bahorgi Ipak Ko'ylak",
            "category": "kiyim",
            "emoji": "👗",
            "description": "Yengil va nafis tabiiy ipak mato, kundalik kiyish uchun juda qulay.",
            "image_url": "https://cdn.example.uz/ipak.jpg",
            "publish_to_channel": True,
            "variants": [
                {"label": "M", "color": "#ffffff", "price": 240000, "old_price": 300000, "stock_qty": 8},
                {"label": "L", "color": "Qora", "price": 240000, "old_price": 300000, "stock_qty": 4},
            ],
        },
        headers=auth_headers(SELLER_ID),
    )
    assert prod.status_code == 200
    prod_id = prod.json()["id"]

    # Both seller channel (@sotuvchi_kanali) and store channel (-1001999888777) should receive sendPhoto
    assert len(posted_calls) == 2
    sent_chats = {kwargs["json"]["chat_id"] for _, kwargs in posted_calls}
    assert sent_chats == {"@sotuvchi_kanali", "-1001999888777"}
    first_payload = posted_calls[0][1]["json"]
    assert posted_calls[0][0].endswith("/sendPhoto")
    assert first_payload["parse_mode"] == "HTML"
    assert "-20%" in first_payload["caption"]
    assert "60 000 so'm" in first_payload["caption"]
    assert "<s>300 000 so'm</s>" in first_payload["caption"]
    assert "<blockquote>" in first_payload["caption"]
    assert "Oq, Qora" in first_payload["caption"]
    assert "#kiyim" in first_payload["caption"]
    btn_url = first_payload["reply_markup"]["inline_keyboard"][0][0]["url"]
    assert btn_url == f"https://t.me/Tez_ShopBot?start=prod_{prod_id}"

    # 3b. Post preview endpoint supports all 3 copywriting styles (sales, premium, minimal)
    prev_sales = client.get(f"/api/products/{prod_id}/post-preview?style=sales", headers=auth_headers(SELLER_ID))
    prev_prem = client.get(f"/api/products/{prod_id}/post-preview?style=premium", headers=auth_headers(SELLER_ID))
    prev_min = client.get(f"/api/products/{prod_id}/post-preview?style=minimal", headers=auth_headers(SELLER_ID))
    assert prev_sales.status_code == 200 and prev_prem.status_code == 200 and prev_min.status_code == 200
    assert "MAXSUS TAKLIF" in prev_prem.json()["caption"]
    assert "<blockquote>" in prev_prem.json()["caption"]
    assert "(-20%)" in prev_min.json()["caption"]
    assert prev_sales.json()["caption"] != prev_prem.json()["caption"] != prev_min.json()["caption"]

    # 4. Manual publish endpoint works & respects ownership + custom caption override
    posted_calls.clear()
    assert client.post(f"/api/products/{prod_id}/publish", headers=auth_headers(CUSTOMER_ID)).status_code == 403
    pub_res = client.post(
        f"/api/products/{prod_id}/publish",
        json={"channel_id": "@test_guruh", "style": "premium"},
        headers=auth_headers(SELLER_ID),
    )
    assert pub_res.status_code == 200
    assert pub_res.json()["ok"] is True
    assert pub_res.json()["sent_count"] == 1
    assert pub_res.json()["targets"] == ["@test_guruh"]
    assert "MAXSUS TAKLIF" in pub_res.json()["caption"]

    # 5. Bot /channel, /newproduct wizard & /start prod_<id> deep-link
    posted_calls.clear()

    async def run_bot_wizard():
        ch_msg = MagicMock()
        ch_msg.from_user.id = SELLER_ID
        ch_msg.from_user.first_name = "Sotuvchi"
        ch_msg.text = "/channel @bot_orqali_kanal"
        ch_msg.bot = None
        ch_msg.answer = AsyncMock()
        await bot_module.cmd_channel(ch_msg)
        assert "@bot_orqali_kanal" in ch_msg.answer.call_args.args[0]

        start_wiz = MagicMock()
        start_wiz.from_user.id = SELLER_ID
        start_wiz.answer = AsyncMock()
        await bot_module.cmd_newproduct(start_wiz)
        assert SELLER_ID in bot_module.new_product_drafts

        skip_photo = MagicMock()
        skip_photo.from_user.id = SELLER_ID
        skip_photo.data = "newprod:skip_photo"
        skip_photo.message.answer = AsyncMock()
        skip_photo.answer = AsyncMock()
        await bot_module.handle_new_product_callback(skip_photo)

        name_msg = MagicMock()
        name_msg.from_user.id = SELLER_ID
        name_msg.photo = None
        name_msg.text = "Yangi Atir"
        name_msg.answer = AsyncMock()
        await bot_module.handle_new_product_step(name_msg)

        cat_cb = MagicMock()
        cat_cb.from_user.id = SELLER_ID
        cat_cb.data = "newprod:cat:parfyum"
        cat_cb.message.answer = AsyncMock()
        cat_cb.answer = AsyncMock()
        await bot_module.handle_new_product_callback(cat_cb)

        price_msg = MagicMock()
        price_msg.from_user.id = SELLER_ID
        price_msg.photo = None
        price_msg.text = "180000 220000"
        price_msg.answer = AsyncMock()
        await bot_module.handle_new_product_step(price_msg)

        details_msg = MagicMock()
        details_msg.from_user.id = SELLER_ID
        details_msg.photo = None
        details_msg.text = "50ml, 100ml | Oltin | 5\nNafis gulli ifor, kun bo'yi saqlanadi."
        details_msg.answer = AsyncMock()
        await bot_module.handle_new_product_step(details_msg)

        assert SELLER_ID not in bot_module.new_product_drafts
        final_reply = details_msg.answer.call_args.args[0]
        assert "Mahsulot do'konga qo'shildi" in final_reply
        assert "Kanal/guruhga post joylandi" in final_reply

        # Deep-link /start prod_<id> shows the product immediately
        deep_msg = MagicMock()
        deep_msg.from_user.id = CUSTOMER_ID
        deep_msg.from_user.first_name = "Mijoz"
        deep_msg.from_user.last_name = None
        deep_msg.from_user.username = "mijoz"
        deep_msg.chat.id = CUSTOMER_ID
        deep_msg.text = f"/start prod_{prod_id}"
        deep_msg.bot = None
        deep_msg.answer = AsyncMock()
        await bot_module.cmd_start(deep_msg)
        assert "Bahorgi Ipak Ko'ylak" in deep_msg.answer.call_args.args[0]

    asyncio.run(run_bot_wizard())
    assert any(kwargs["json"]["chat_id"] == "@bot_orqali_kanal" for _, kwargs in posted_calls)
