"""Quick cashier switch: a personal PIN on a trusted counter device (ADR-048)."""

from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

import pytest
from sqlalchemy.orm import Session

from app.audit.models import AuditLog
from app.auth.models import Membership, User, UserSession
from app.auth.service import hash_password
from app.quick_switch.models import PosDevice, StaffPin
from app.tests.test_customer_order_deposits import PASSWORD, _owner

pytestmark = pytest.mark.usefixtures("fast_business_auth")
DEVICE = "kova_pos_device"


def _member(db: Session, tenant_id: UUID, role: str = "cashier") -> str:
    email = f"{role}-{uuid4().hex}@example.com"
    now = datetime.now(UTC)
    user = User(email=email, hashed_password=hash_password(PASSWORD), is_email_verified=True,
                is_active=True, created_at=now, updated_at=now)
    db.add(user)
    db.flush()
    db.add(Membership(tenant_id=tenant_id, user_id=user.id, role=role, is_active=True,
                      created_at=now))
    db.commit()
    return email


def _login(client, email: str) -> None:
    client.post("/api/v1/auth/logout")
    for name in ("access_token", "refresh_token"):
        client.cookies.delete(name)
    response = client.post("/api/v1/auth/login", json={"email": email, "password": PASSWORD})
    assert response.status_code == 200, response.text


def _set_pin(client, pin: str, name: str, expect: int = 200):
    response = client.put("/api/v1/auth/pin", json={"pin": pin, "display_name": name})
    assert response.status_code == expect, response.text
    return response.json()


def _people(client):
    return client.get("/api/v1/auth/pin/people")


def _switch(client, membership_id: str, pin: str):
    return client.post("/api/v1/auth/pin/login", json={"membership_id": membership_id, "pin": pin})


def _probe(client) -> dict:
    return client.get("/api/v1/auth/session").json()


def _device_setup(client, db: Session, prefix: str):
    tenant_id, owner_email = _owner(client, db, prefix)
    cashier_email = _member(db, tenant_id)
    _login(client, cashier_email)
    _set_pin(client, "2580", "Ana")
    _login(client, owner_email)
    _set_pin(client, "3691", "Lupita")
    enabled = client.post("/api/v1/auth/pin-devices", json={"name": "Caja mostrador"})
    assert enabled.status_code == 201, enabled.text
    assert client.cookies.get(DEVICE)
    people = {person["display_name"]: person for person in _people(client).json()["people"]}
    return tenant_id, owner_email, cashier_email, people


def test_each_person_sets_their_own_pin(client, db: Session) -> None:
    tenant_id, _ = _owner(client, db, "pin-propio")
    assert client.get("/api/v1/auth/pin").json() == {"has_pin": False, "display_name": None}
    for trivial in ("1111", "1234", "98765", "12a4", "123"):
        response = client.put("/api/v1/auth/pin", json={"pin": trivial, "display_name": "Lupita"})
        assert response.status_code in (400, 422), trivial
    assert _set_pin(client, "2580", " Lupita ") == {"has_pin": True, "display_name": "Lupita"}
    row = db.query(StaffPin).filter(StaffPin.tenant_id == tenant_id).one()
    assert "2580" not in row.pin_hash and row.pin_hash.startswith("$2")

    _login(client, _member(db, tenant_id))
    _set_pin(client, "4826", "lupita", expect=409)  # names are unique, whatever the case
    _set_pin(client, "4826", "Ana")


def test_switching_needs_an_enabled_device(client, db: Session) -> None:
    tenant_id, owner_email = _owner(client, db, "sin-dispositivo")
    _set_pin(client, "3691", "Lupita")
    membership = db.query(Membership).filter(Membership.tenant_id == tenant_id).one()
    assert _people(client).status_code == 401
    assert _switch(client, str(membership.id), "3691").status_code == 401
    client.cookies.set(DEVICE, "not-a-device", path="/api/v1/auth")
    assert _people(client).status_code == 401


def test_a_cashier_switches_in_with_a_pin_and_cannot_reach_admin(client, db: Session) -> None:
    tenant_id, owner_email, _, people = _device_setup(client, db, "cambio")
    assert set(people) == {"Ana", "Lupita"}
    owner_session = db.query(UserSession).filter(
        UserSession.tenant_id == tenant_id, UserSession.revoked_at.is_(None)).one()

    switched = _switch(client, str(people["Ana"]["membership_id"]), "2580")
    assert switched.status_code == 200, switched.text
    probe = _probe(client)
    assert probe["user"]["role"] == "cashier" and probe["auth_method"] == "pin"
    assert probe["quick_switch_device"]["name"] == "Caja mostrador"
    db.refresh(owner_session)
    assert owner_session.revoked_at is not None  # the owner was signed out on this browser
    pin_session = db.query(UserSession).filter(UserSession.auth_method == "pin").one()
    assert pin_session.expires_at.replace(tzinfo=UTC) <= datetime.now(UTC) + timedelta(hours=12)
    assert db.query(AuditLog).filter(AuditLog.action == "auth.pin_login").count() == 1

    # The owner switching in by PIN sells, but administration asks for the password.
    assert _switch(client, str(people["Lupita"]["membership_id"]), "3691").status_code == 200
    assert _probe(client)["user"]["role"] == "owner"
    for method, path, body in (
        ("get", "/api/v1/employees", None),
        ("put", "/api/v1/settings/receipt", {"paper_width_mm": 58}),
        ("post", "/api/v1/auth/pin-devices", {"name": "Otra"}),
        ("put", "/api/v1/auth/pin", {"pin": "4826", "display_name": "Lupita"}),
        ("get", "/api/v1/export/account", None),
    ):
        response = getattr(client, method)(path, **({"json": body} if body else {}))
        assert response.status_code == 403, (path, response.text)
        if path != "/api/v1/settings/receipt":
            assert response.json()["detail"]["reason"] == "password_required", path
    product = client.post("/api/v1/catalog/products", json={"name": "Concha", "price_amount": "18"},
                          headers={"Idempotency-Key": str(uuid4())})
    assert product.status_code == 201, product.text
    sale = client.post("/api/v1/orders", headers={"Idempotency-Key": str(uuid4())}, json={
        "items": [{"product_id": product.json()["id"], "quantity": 1}],
        "payments": [{"method": "bank_transfer", "amount": "18.00"}],
    })
    assert sale.status_code == 201, sale.text

    _login(client, owner_email)  # the password session gets administration back
    assert client.get("/api/v1/employees").status_code == 200
    assert _probe(client)["auth_method"] == "password"


def test_five_wrong_pins_lock_that_person(client, db: Session) -> None:
    _, _, _, people = _device_setup(client, db, "bloqueo")
    ana = str(people["Ana"]["membership_id"])
    for _ in range(5):
        wrong = _switch(client, ana, "0007")
        assert wrong.status_code == 401
        assert wrong.json()["detail"] == "El PIN no es correcto."
    locked = _switch(client, ana, "2580")
    assert locked.status_code == 429 and "Retry-After" in locked.headers
    assert next(p for p in _people(client).json()["people"] if p["display_name"] == "Ana")["locked"]
    assert db.query(AuditLog).filter(AuditLog.action == "auth.pin_failed").count() == 4
    assert db.query(AuditLog).filter(AuditLog.action == "auth.pin_locked").count() == 1
    # Others on the device are not affected.
    assert _switch(client, str(people["Lupita"]["membership_id"]), "3691").status_code == 200


def test_revoking_a_device_ends_its_sessions(client, db: Session) -> None:
    tenant_id, owner_email, _, people = _device_setup(client, db, "revocar")
    device_cookie = client.cookies.get(DEVICE)
    assert _switch(client, str(people["Ana"]["membership_id"]), "2580").status_code == 200
    _login(client, owner_email)
    devices = client.get("/api/v1/auth/pin-devices").json()
    assert [device["name"] for device in devices] == ["Caja mostrador"]
    revoked = client.post(f"/api/v1/auth/pin-devices/{devices[0]['id']}/revoke")
    assert revoked.status_code == 204, revoked.text
    assert db.query(UserSession).filter(UserSession.auth_method == "pin",
                                        UserSession.revoked_at.is_(None)).count() == 0
    client.cookies.set(DEVICE, device_cookie, path="/api/v1/auth")
    assert _people(client).status_code == 401
    assert db.query(PosDevice).one().revoked_at is not None


def test_a_pin_session_lives_one_working_day(client, db: Session) -> None:
    _, _, _, people = _device_setup(client, db, "jornada")
    assert _switch(client, str(people["Ana"]["membership_id"]), "2580").status_code == 200
    assert client.post("/api/v1/auth/refresh").status_code == 200
    session = db.query(UserSession).filter(UserSession.auth_method == "pin").one()
    session.created_at = datetime.now(UTC) - timedelta(hours=13)
    db.commit()
    assert client.post("/api/v1/auth/refresh").status_code == 401


def test_the_owner_can_clear_a_forgotten_pin(client, db: Session) -> None:
    tenant_id, owner_email, _, people = _device_setup(client, db, "olvido")
    ana = str(people["Ana"]["membership_id"])
    assert client.get("/api/v1/employees/pins").json() == sorted(
        [ana, str(people["Lupita"]["membership_id"])])
    assert client.delete(f"/api/v1/employees/{ana}/pin").status_code == 204
    assert [p["display_name"] for p in _people(client).json()["people"]] == ["Lupita"]
    assert _switch(client, ana, "2580").status_code == 401
    assert client.delete(f"/api/v1/employees/{uuid4()}/pin").status_code == 404


def test_a_device_never_opens_another_business(client, db: Session) -> None:
    _, _, _, _ = _device_setup(client, db, "propio")
    device_cookie = client.cookies.get(DEVICE)
    client.post("/api/v1/auth/logout")
    client.cookies.clear()
    other_tenant, _ = _owner(client, db, "ajeno")
    _set_pin(client, "3691", "Rosa")
    other = db.query(Membership).filter(Membership.tenant_id == other_tenant).one()
    client.post("/api/v1/auth/logout")
    client.cookies.clear()
    client.cookies.set(DEVICE, device_cookie, path="/api/v1/auth")
    assert "Rosa" not in {p["display_name"] for p in _people(client).json()["people"]}
    assert _switch(client, str(other.id), "3691").status_code == 401
