from pathlib import Path


FRONTEND_FILE = Path(__file__).resolve().parents[2] / "frontend" / "index.html"


def test_cart_checkout_opens_the_overlay():
    source = FRONTEND_FILE.read_text(encoding="utf-8")
    checkout = source[source.index("function openCheckout()") : source.index("async function applyPromoCode()")]

    assert "document.getElementById('overlay').classList.add('show');" in checkout
    assert "if(toCheckout) toCheckout.onclick = openCheckout;" in source


def test_new_order_is_visible_in_customer_order_history():
    source = FRONTEND_FILE.read_text(encoding="utf-8")

    assert "async function openOrdersPage()" in source
    assert "orders = await api('/api/orders/my');" in source
    assert "orders = [order, ...orders.filter(item => item.id !== order.id)];" in source


def test_admin_has_a_separate_management_mode():
    source = FRONTEND_FILE.read_text(encoding="utf-8")

    assert "body.management-mode .topbar{display:none;}" in source
    assert "document.body.classList.toggle('management-mode', sellerMode);" in source
    assert "{ key: 'dashboard', icon: '◈', name: 'Admin panel'" in source
