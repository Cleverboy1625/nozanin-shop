from unittest.mock import Mock, patch

from app import report_service


def test_send_telegram_message_calls_telegram_api_when_token_exists():
    response = Mock(status_code=200)
    with patch.object(report_service.settings, "BOT_TOKEN", "test-token"), patch.object(
        report_service.httpx, "post", return_value=response
    ) as post:
        assert report_service.send_telegram_message(12345, "Yangi buyurtma") is True

    assert post.call_args.args[0].endswith("/bottest-token/sendMessage")
    assert post.call_args.kwargs["json"] == {"chat_id": 12345, "text": "Yangi buyurtma"}


def test_send_telegram_message_returns_false_without_token():
    with patch.object(report_service.settings, "BOT_TOKEN", ""):
        assert report_service.send_telegram_message(12345, "Yangi buyurtma") is False
