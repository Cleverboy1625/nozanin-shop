from pathlib import Path


ORDERS_FILE = Path(__file__).resolve().parents[1] / "app" / "routers" / "orders.py"


def test_order_notifications_use_fastapi_background_tasks():
    source = ORDERS_FILE.read_text(encoding="utf-8")

    assert "from fastapi import APIRouter, BackgroundTasks" in source
    assert "background_tasks.add_task(" in source
    assert "asyncio.create_task" not in source
