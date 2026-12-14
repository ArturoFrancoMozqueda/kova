"""F-01: a failed subscription charge notifies the owner once, without breaking the webhook."""

import time
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.billing import service as billing_service
from app.billing.models import Subscription
from app.shared.timezone import DEFAULT_TIMEZONE
from app.tests.test_billing_api import (
    _configure_stripe,
    _signup_verify_login,
    _stripe_event,
    _stripe_signature,
)

pytestmark = pytest.mark.usefixtures("fast_business_auth")
WEBHOOK = "/api/v1/billing/webhooks/stripe"


def _post(client: TestClient, payload: bytes):
    response = client.post(
        WEBHOOK, content=payload, headers={"Stripe-Signature": _stripe_signature(payload)}
    )
    assert response.status_code == 200, response.text
    return response


def _failed_invoice(
    subscription_id: str, *, attempt: int, invoice_id: str = "in_failed_qa", offset: int = 0
):
    return _stripe_event(
        "invoice.payment_failed",
        {
            "id": invoice_id,
            "object": "invoice",
            "number": "KOVA-0042",
            "subscription": subscription_id,
            "metadata": {},
            "attempt_count": attempt,
            "amount_due": 49900,
            "amount_remaining": 49900,
            "currency": "mxn",
        },
        # Strictly newer events apply directly; equal timestamps would ask Stripe to reconcile.
        created=int(time.time()) + offset,
    )


def _past_due_candidate(client: TestClient, db: Session) -> tuple[str, Subscription, str]:
    email = f"failed-{uuid4().hex}@example.com"
    tenant = _signup_verify_login(client, email, "Cobro fallido")
    subscription_id = f"sub_failed_{uuid4().hex}"
    subscription = Subscription(
        tenant_id=UUID(tenant["tenant_id"]),
        stripe_subscription_id=subscription_id,
        status="active",
    )
    db.add(subscription)
    db.commit()
    return email, subscription, subscription_id


@pytest.fixture
def sent(monkeypatch):
    calls: list[dict] = []
    monkeypatch.setattr(
        billing_service.email_service,
        "send_payment_failed_email",
        lambda **kwargs: calls.append(kwargs) or True,
    )
    return calls


def test_first_failed_charge_emails_amount_deadline_and_never_repeats(
    client: TestClient, db: Session, monkeypatch, sent
) -> None:
    _configure_stripe(monkeypatch)
    email, subscription, subscription_id = _past_due_candidate(client, db)
    first = _failed_invoice(subscription_id, attempt=1)
    _post(client, first)
    db.refresh(subscription)
    assert subscription.status == "past_due"
    assert len(sent) == 1
    call = sent[0]
    assert call["to"] == email
    assert call["amount_minor_units"] == 49900
    assert call["currency"] == "MXN"
    assert call["invoice_number"] == "KOVA-0042"
    deadline = subscription.grace_period_ends_at
    assert deadline - subscription.past_due_at == timedelta(hours=48)
    local = deadline.astimezone(ZoneInfo(DEFAULT_TIMEZONE))
    assert call["grace_ends_text"].startswith(f"{local.day} de ")
    assert call["grace_ends_text"].endswith(f"{local:%H:%M} h")

    # A redelivered event, Stripe's retry of the same invoice and a newer duplicate
    # event all belong to the same past-due episode: no second notice.
    _post(client, first)
    _post(client, _failed_invoice(subscription_id, attempt=2, offset=1))
    _post(client, _failed_invoice(subscription_id, attempt=1, offset=2))
    db.refresh(subscription)
    assert subscription.grace_period_ends_at == deadline
    assert len(sent) == 1


def test_failed_charge_without_a_known_first_failure_sends_nothing(
    client: TestClient, db: Session, monkeypatch, sent
) -> None:
    _configure_stripe(monkeypatch)
    _, subscription, subscription_id = _past_due_candidate(client, db)
    # A later attempt cannot establish the grace window, so there is no deadline to promise.
    _post(client, _failed_invoice(subscription_id, attempt=3))
    db.refresh(subscription)
    assert subscription.status == "past_due"
    assert subscription.grace_period_ends_at is None
    assert sent == []


def test_expired_grace_does_not_promise_a_past_deadline(
    client: TestClient, db: Session, monkeypatch, sent
) -> None:
    _configure_stripe(monkeypatch)
    _, subscription, subscription_id = _past_due_candidate(client, db)
    payload = _stripe_event(
        "invoice.payment_failed",
        {
            "id": "in_failed_old",
            "object": "invoice",
            "subscription": subscription_id,
            "metadata": {},
            "attempt_count": 1,
            "amount_due": 49900,
            "currency": "mxn",
        },
        created=int((datetime.now(UTC) - timedelta(days=3)).timestamp()),
    )
    _post(client, payload)
    db.refresh(subscription)
    assert subscription.status == "past_due"
    assert sent == []


def test_notice_failure_never_breaks_webhook_processing(
    client: TestClient, db: Session, monkeypatch
) -> None:
    _configure_stripe(monkeypatch)
    _, subscription, subscription_id = _past_due_candidate(client, db)
    committed_statuses = []

    def explode(**_kwargs):
        db.refresh(subscription)
        committed_statuses.append(subscription.status)
        raise RuntimeError("provider down")

    monkeypatch.setattr(billing_service.email_service, "send_payment_failed_email", explode)
    _post(client, _failed_invoice(subscription_id, attempt=1))
    assert committed_statuses == ["past_due"]
    db.refresh(subscription)
    assert subscription.status == "past_due"
    assert subscription.grace_period_ends_at is not None


def test_successful_payment_closes_the_episode_and_a_new_failure_notifies_again(
    client: TestClient, db: Session, monkeypatch, sent
) -> None:
    _configure_stripe(monkeypatch)
    monkeypatch.setattr(billing_service, "_send_payment_receipt_for_tenant", lambda *_a, **_k: None)
    monkeypatch.setattr(billing_service, "_retrieve_live_period", lambda *_a, **_k: (None, None))
    _, subscription, subscription_id = _past_due_candidate(client, db)
    _post(client, _failed_invoice(subscription_id, attempt=1, invoice_id="in_month_1"))
    paid = _stripe_event(
        "invoice.payment_succeeded",
        {"id": "in_month_1", "object": "invoice", "subscription": subscription_id, "metadata": {}},
        created=int(time.time()) + 1,
    )
    _post(client, paid)
    db.refresh(subscription)
    assert subscription.status == "active"
    assert subscription.past_due_at is None
    next_month = _stripe_event(
        "invoice.payment_failed",
        {
            "id": "in_month_2",
            "object": "invoice",
            "subscription": subscription_id,
            "metadata": {},
            "attempt_count": 1,
            "amount_due": 49900,
            "currency": "mxn",
        },
        created=int(time.time()) + 2,
    )
    _post(client, next_month)
    assert len(sent) == 2
