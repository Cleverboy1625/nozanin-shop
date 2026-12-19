from datetime import date, timedelta

from app.schemas import OrderIn


def test_order_accepts_text_address_without_delivery_coordinates():
    """Telegram lokatsiya ruxsatini bermasa checkout bloklanmasligi kerak."""
    order = OrderIn(
        customer_name="Test User",
        customer_phone="+998901234567",
        customer_address="Toshkent, Chilonzor tumani",
        delivery_date=date.today() + timedelta(days=1),
        items=[{"variant_id": "variant-1", "qty": 1}],
    )

    assert order.delivery_latitude is None
    assert order.delivery_longitude is None
