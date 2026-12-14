"""500 responses explain the failure in Spanish and carry a short support reference.

The reference is the first 8 alphanumeric characters of the request id that
logs and Sentry already record, so support can find the incident without the
body exposing exception text, SQL or internal names.
"""

import logging
import re

from fastapi.testclient import TestClient
from sqlalchemy.exc import OperationalError

from app.main import create_app
from app.middleware.body_size import MAX_REQUEST_BYTES


def _failing_client() -> TestClient:
    app = create_app(lazy_routes=True)

    @app.get("/boom")
    def boom() -> None:
        raise RuntimeError("secret internal detail")

    @app.get("/db-boom")
    def db_boom() -> None:
        raise OperationalError("SELECT secret FROM tenants", {}, Exception("conn refused"))

    return TestClient(app, raise_server_exceptions=False)


def _assert_safe_reference(response, request_id: str) -> None:
    assert response.status_code == 500
    body = response.json()
    reference = request_id.replace("-", "")[:8].upper()
    assert body["reference"] == reference
    assert f"comparte la referencia {reference} con soporte" in body["detail"]
    assert body["detail"].startswith("Tuvimos un problema de nuestro lado.")
    text = response.text
    for leaked in ("secret", "SELECT", "RuntimeError", "conn refused", "Internal server error"):
        assert leaked not in text
    assert response.headers["x-request-id"] == request_id


def test_unhandled_error_returns_spanish_message_with_reference() -> None:
    request_id = "3f2a9c1e-0000-4000-8000-000000000001"
    response = _failing_client().get("/boom", headers={"x-request-id": request_id})
    _assert_safe_reference(response, request_id)


def test_database_error_returns_spanish_message_with_reference() -> None:
    request_id = "a1b2c3d4-0000-4000-8000-000000000002"
    response = _failing_client().get("/db-boom", headers={"x-request-id": request_id})
    _assert_safe_reference(response, request_id)
    assert "Database error" not in response.text


def test_invalid_request_id_is_replaced_in_the_response_and_the_log(monkeypatch) -> None:
    from app.observability.logging import request_id_var

    logged = []

    def record_exception(*_args, **_kwargs):
        logged.append(request_id_var.get())

    monkeypatch.setattr(logging.getLogger("app.request"), "exception", record_exception)
    invalid = "<script>x</script>"
    response = _failing_client().get("/boom", headers={"x-request-id": invalid})
    assert response.status_code == 500
    reference = response.json()["reference"]
    assert re.fullmatch(r"[0-9A-Z]{8}", reference)
    assert invalid not in response.text
    assert logged == [response.headers["x-request-id"]]
    assert reference == logged[0].replace("-", "")[:8].upper()


def test_generated_request_id_backs_the_reference() -> None:
    response = _failing_client().get("/boom")
    assert response.status_code == 500
    request_id = response.headers["x-request-id"]
    assert response.json()["reference"] == request_id.replace("-", "")[:8].upper()


def test_oversized_body_is_rejected_in_spanish() -> None:
    app = create_app(lazy_routes=True)

    @app.post("/sink")
    async def sink() -> dict[str, bool]:
        return {"ok": True}

    response = TestClient(app).post(
        "/sink", content=b"x", headers={"content-length": str(MAX_REQUEST_BYTES + 1)}
    )
    assert response.status_code == 413
    assert response.json() == {
        "detail": "El archivo o los datos enviados son demasiado grandes. Usa un archivo más ligero."
    }
