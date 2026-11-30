"""Auth flow integration tests (Sprint 0B)."""

from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from app.catalog.models import Product

# ── Helpers ───────────────────────────────────────────────────────────────────


def _signup(client: TestClient, email="owner@example.com", tenant="Acme Bakery") -> dict:
    r = client.post(
        "/api/v1/auth/signup",
        json={
            "email": email,
            "password": "S3cur3pass!",
            "tenant_name": tenant,
            "accepted_terms": True,
        },
    )
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["reason"] == "signup_received"
    return body


def _verify(client: TestClient, token: str) -> None:
    r = client.post("/api/v1/auth/verify", json={"token": token})
    assert r.status_code == 200, r.text


def _login(client: TestClient, email="owner@example.com", password="S3cur3pass!") -> TestClient:
    r = client.post("/api/v1/auth/login", json={"email": email, "password": password})
    assert r.status_code == 200, r.text
    return r


def signup_and_login(client: TestClient, email="owner@example.com", tenant="Acme Bakery") -> None:
    data = _signup(client, email=email, tenant=tenant)
    _verify(client, data["dev_verification_token"])
    _login(client, email=email)


# ── Signup ────────────────────────────────────────────────────────────────────


def test_signup_creates_user_and_tenant(client):
    data = _signup(client)
    assert data["user_id"]
    assert data["tenant_id"]
    assert "dev_verification_token" in data


def test_signup_starts_with_empty_catalog(client, db):
    data = _signup(client, email="empty-catalog@example.com", tenant="Empty Catalog Bakery")

    product_count = db.query(Product).filter(Product.tenant_id == data["tenant_id"]).count()

    assert product_count == 0


def test_signup_existing_verified_user_returns_generic_acknowledgement(client):
    data = _signup(client)
    _verify(client, data["dev_verification_token"])

    r = client.post(
        "/api/v1/auth/signup",
        json={
            "email": "owner@example.com",
            "password": "S3cur3pass!",
            "tenant_name": "X",
            "accepted_terms": True,
        },
    )
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["reason"] == "signup_received"
    # Must not leak tenant identifiers on the in-use branch.
    assert body["user_id"] is None
    assert body["tenant_id"] is None
    assert body["dev_verification_token"] is None


def test_signup_existing_unverified_user_resends_verification(client):
    first = _signup(client)
    original_token = first["dev_verification_token"]

    r = client.post(
        "/api/v1/auth/signup",
        json={
            "email": "owner@example.com",
            "password": "S3cur3pass!",
            "tenant_name": "Acme Bakery",
            "accepted_terms": True,
        },
    )
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["reason"] == "signup_received"
    new_token = body["dev_verification_token"]
    assert new_token is not None
    assert new_token != original_token

    # New token works.
    v = client.post("/api/v1/auth/verify", json={"token": new_token})
    assert v.status_code == 200

    # Old token has been invalidated.
    v_old = client.post("/api/v1/auth/verify", json={"token": original_token})
    assert v_old.status_code == 400


def test_signup_rejects_without_terms_acceptance(client):
    r = client.post(
        "/api/v1/auth/signup",
        json={
            "email": "no-consent@example.com",
            "password": "S3cur3pass!",
            "tenant_name": "No Consent Bakery",
            "accepted_terms": False,
        },
    )
    assert r.status_code == 400, r.text


def test_signup_persists_terms_consent_timestamp_and_ip(client, db):
    from app.auth.models import User

    data = _signup(client)
    user = db.query(User).filter(User.id == data["user_id"]).one()
    assert user.terms_accepted_at is not None
    # TestClient uses "testclient" as host; the dependency stores whatever
    # request.client.host returns. Asserting non-empty is enough to confirm
    # the value is being threaded through.
    assert user.terms_accepted_ip is not None


def test_signup_returns_dev_token_in_local_env(client):
    data = _signup(client)
    assert data["dev_verification_token"] is not None


# ── Verify ────────────────────────────────────────────────────────────────────


def test_verify_email(client):
    data = _signup(client)
    r = client.post("/api/v1/auth/verify", json={"token": data["dev_verification_token"]})
    assert r.status_code == 200


def test_verify_invalid_token_returns_400(client):
    r = client.post("/api/v1/auth/verify", json={"token": "notavalidtoken"})
    assert r.status_code == 400


# ── Login ─────────────────────────────────────────────────────────────────────


def test_login_sets_cookies(client):
    data = _signup(client)
    _verify(client, data["dev_verification_token"])
    r = _login(client)
    assert "access_token" in r.cookies
    assert "refresh_token" in r.cookies


def test_login_wrong_password_returns_401(client):
    data = _signup(client)
    _verify(client, data["dev_verification_token"])
    r = client.post("/api/v1/auth/login", json={"email": "owner@example.com", "password": "wrong"})
    assert r.status_code == 401


# Behaviour change (2026-08): verification is no longer a wall in front of the
# product. A third of every account ever created never confirmed its address and
# therefore never got in — an invisible loss, since the funnel only counted
# signups. The password check is unchanged; what moved is *where* verification is
# enforced. See docs/audits/DIAGNOSTICO-CRECIMIENTO-2026-08-09.md.
def test_login_unverified_email_succeeds_but_is_flagged(client):
    _signup(client)
    r = client.post(
        "/api/v1/auth/login", json={"email": "owner@example.com", "password": "S3cur3pass!"}
    )
    assert r.status_code == 200
    assert "access_token" in r.cookies

    # The client needs the flag to show the verification banner and disable the
    # paid CTA rather than letting the person walk into a 403.
    me = client.get("/api/v1/auth/me")
    assert me.status_code == 200
    assert me.json()["user"]["email_verified"] is False


def test_unverified_account_cannot_start_a_subscription(client):
    """The wall moved to the paid boundary: explore and sell, never pay."""
    _signup(client)
    login = client.post(
        "/api/v1/auth/login", json={"email": "owner@example.com", "password": "S3cur3pass!"}
    )
    assert login.status_code == 200

    r = client.post("/api/v1/billing/checkout", headers={"Idempotency-Key": "unverified-1"})
    assert r.status_code == 403


def test_verified_account_reports_email_verified(client):
    data = _signup(client)
    _verify(client, data["dev_verification_token"])
    _login(client)

    assert client.get("/api/v1/auth/me").json()["user"]["email_verified"] is True


# ── Me ────────────────────────────────────────────────────────────────────────


def test_me_returns_user_and_tenant(client):
    signup_and_login(client)
    r = client.get("/api/v1/auth/me")
    assert r.status_code == 200
    body = r.json()
    assert body["user"]["email"] == "owner@example.com"
    assert body["user"]["role"] == "owner"
    assert body["tenant_id"]
    assert body["feature_flags"] == {
        "margin_reports": False,
        "customer_orders": True,
        "fiscal_global_drafts": True,
    }


def test_me_unauthenticated_returns_401(client):
    r = client.get("/api/v1/auth/me")
    assert r.status_code == 401


def test_session_probe_returns_false_without_cookie(client):
    r = client.get("/api/v1/auth/session")
    assert r.status_code == 200
    assert r.json() == {
        "authenticated": False,
        "commercial_access": None,
        "user": None,
        "tenant_id": None,
        "tenant_name": None,
        "feature_flags": None,
        # Quick cashier switch (ADR-048): unset without a session.
        "auth_method": None,
        "quick_switch_device": None,
    }


def test_session_probe_returns_user_and_tenant_when_authenticated(client):
    signup_and_login(client)
    r = client.get("/api/v1/auth/session")
    assert r.status_code == 200
    body = r.json()
    assert body["authenticated"] is True
    assert body["user"]["email"] == "owner@example.com"
    assert body["feature_flags"] == {
        "margin_reports": False,
        "customer_orders": True,
        "fiscal_global_drafts": True,
    }
    assert body["tenant_name"] == "Acme Bakery"


def test_stale_tab_identity_precondition_blocks_mutation(client):
    signup_and_login(client, email="identity-precondition@example.com")
    session = client.get("/api/v1/auth/session").json()

    response = client.post(
        "/api/v1/catalog/categories",
        headers={
            "Idempotency-Key": "stale-tab-category",
            "X-Kova-Expected-Tenant": str(uuid4()),
            "X-Kova-Expected-User": session["user"]["id"],
        },
        json={"name": "No debe crearse"},
    )

    assert response.status_code == 409
    assert response.headers["X-Kova-Identity-Mismatch"] == "true"
    assert "X-Kova-Identity-Mismatch" in response.headers["Access-Control-Expose-Headers"]

    stale_user = client.post(
        "/api/v1/catalog/categories",
        headers={
            "Idempotency-Key": "stale-user-category",
            "X-Kova-Expected-Tenant": session["tenant_id"],
            "X-Kova-Expected-User": str(uuid4()),
        },
        json={"name": "Tampoco debe crearse"},
    )
    assert stale_user.status_code == 409
    assert stale_user.headers["X-Kova-Identity-Mismatch"] == "true"
    assert client.get("/api/v1/catalog/categories").json() == []

    preflight = client.options(
        "/api/v1/catalog/categories",
        headers={
            "Origin": "http://localhost:5173",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": (
                "x-kova-expected-tenant,x-kova-expected-user,idempotency-key"
            ),
        },
    )
    assert preflight.status_code == 200
    allowed_headers = preflight.headers["Access-Control-Allow-Headers"].lower()
    assert "x-kova-expected-tenant" in allowed_headers
    assert "x-kova-expected-user" in allowed_headers


# ── Refresh ───────────────────────────────────────────────────────────────────


def test_refresh_issues_new_access_token(client):
    signup_and_login(client)
    r = client.post("/api/v1/auth/refresh")
    assert r.status_code == 200
    # Session is still valid after refresh
    r2 = client.get("/api/v1/auth/me")
    assert r2.status_code == 200


def test_refresh_without_cookie_returns_401(client):
    r = client.post("/api/v1/auth/refresh")
    assert r.status_code == 401


# ── Logout ────────────────────────────────────────────────────────────────────


def test_logout_revokes_session(client):
    signup_and_login(client)
    r = client.post("/api/v1/auth/logout")
    assert r.status_code == 204
    # Subsequent authenticated request fails
    r2 = client.get("/api/v1/auth/me")
    assert r2.status_code == 401


@pytest.mark.parametrize("access_state", ["missing", "expired"])
def test_logout_after_access_expiry_revokes_only_current_session(
    client, db, monkeypatch, access_state,
):
    from app.auth import service
    from app.auth.models import UserSession
    from app.config import settings
    from app.main import app

    signup_and_login(client)
    refresh = client.cookies.get("refresh_token")
    csrf = client.cookies.get("csrf_token")
    payload = service.decode_access_token(client.cookies.get("access_token"))
    other = TestClient(app)
    _login(other)

    client.cookies.delete("access_token")
    if access_state == "expired":
        monkeypatch.setattr(settings, "access_token_ttl_seconds", -1)
        expired = service.create_access_token(
            payload["sub"], payload["tid"], payload["jti"],
        )
        client.cookies.set("access_token", expired, domain="testserver.local", path="/")

    result = client.post("/api/v1/auth/logout")
    assert result.status_code == 204, result.text
    assert not any(client.cookies.get(name) for name in (
        "access_token", "refresh_token", "csrf_token",
    ))
    assert db.query(UserSession).filter(UserSession.revoked_at.is_not(None)).count() == 1
    assert other.get("/api/v1/auth/me").status_code == 200
    # The cleared refresh cookie cannot reopen the account if replayed later.
    client.cookies.set("refresh_token", refresh)
    client.cookies.set("csrf_token", csrf)
    assert client.post("/api/v1/auth/refresh").status_code == 401
    client.cookies.clear()
    assert client.get("/api/v1/auth/session").json()["authenticated"] is False


def test_logout_access_fallback_preserves_another_tenants_session(client):
    from app.main import app

    signup_and_login(client)
    other = TestClient(app)
    signup_and_login(other, email="other-logout@example.com", tenant="Other business")
    other_identity = other.get("/api/v1/auth/me").json()
    client.cookies.delete("refresh_token")
    result = client.post("/api/v1/auth/logout", json={
        "tenant_id": other_identity["tenant_id"],
        "user_id": other_identity["user"]["id"],
    })
    assert result.status_code == 204, result.text
    assert other.get("/api/v1/auth/me").status_code == 200
    assert other.post("/api/v1/auth/refresh").status_code == 200


def test_logout_without_session_is_idempotent(client):
    assert client.post("/api/v1/auth/logout").status_code == 204
    assert client.post("/api/v1/auth/logout").status_code == 204


def test_logout_all_revokes_all_sessions(client):
    signup_and_login(client)
    r = client.post("/api/v1/auth/logout-all")
    assert r.status_code == 204
    r2 = client.get("/api/v1/auth/me")
    assert r2.status_code == 401


# ── Password reset ────────────────────────────────────────────────────────────


def test_password_reset_flow(client):
    data = _signup(client)
    _verify(client, data["dev_verification_token"])

    # Request reset
    r = client.post("/api/v1/auth/password-reset/request", json={"email": "owner@example.com"})
    assert r.status_code == 200
    reset_token = r.json()["dev_reset_token"]
    assert reset_token

    # Confirm reset
    r2 = client.post(
        "/api/v1/auth/password-reset/confirm",
        json={"token": reset_token, "new_password": "N3wpass!"},
    )
    assert r2.status_code == 200

    # Old password rejected
    r3 = client.post(
        "/api/v1/auth/login", json={"email": "owner@example.com", "password": "S3cur3pass!"}
    )
    assert r3.status_code == 401

    # New password accepted
    r4 = client.post(
        "/api/v1/auth/login", json={"email": "owner@example.com", "password": "N3wpass!"}
    )
    assert r4.status_code == 200


def test_password_reset_unknown_email_still_200(client):
    r = client.post("/api/v1/auth/password-reset/request", json={"email": "ghost@example.com"})
    assert r.status_code == 200


def test_password_reset_token_single_use(client):
    data = _signup(client)
    _verify(client, data["dev_verification_token"])
    r = client.post("/api/v1/auth/password-reset/request", json={"email": "owner@example.com"})
    token = r.json()["dev_reset_token"]

    client.post(
        "/api/v1/auth/password-reset/confirm", json={"token": token, "new_password": "N3wpass!"}
    )
    r2 = client.post(
        "/api/v1/auth/password-reset/confirm", json={"token": token, "new_password": "Another1!"}
    )
    assert r2.status_code == 400
