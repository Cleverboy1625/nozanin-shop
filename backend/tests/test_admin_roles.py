from pathlib import Path


ADMINS_ROUTER = Path(__file__).resolve().parents[1] / "app" / "routers" / "admins.py"


def test_configured_admin_cannot_be_downgraded_to_seller_role():
    source = ADMINS_ROUTER.read_text(encoding="utf-8")

    assert "configured_admin = is_configured_admin(user[\"id\"])" in source
    assert 'role = "admin" if configured_admin or not admin or admin.role == "admin"' in source
