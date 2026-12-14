import hashlib
import hmac
import json
import logging
import re
import time
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from functools import partial
from typing import Any
from urllib.parse import urlsplit
from uuid import UUID, uuid4

from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.audit import service as audit_service
from app.auth.models import Membership, User, UserSession
from app.billing import repository, risk
from app.billing.access import (
    BILLING_MAX_GRACE_DAYS,
    get_billing_access_status,
    has_complimentary_access,
    serialize_billing_access,
)
from app.billing.models import CheckoutAttempt, Subscription, WebhookEvent
from app.billing.plans import (
    PLANS,
    CommercialPlan,
    available_plans,
    build_plan_snapshot,
    configured_price_id,
    is_tiered_tenant,
    plan_for_price,
    tiered_pricing_enabled,
)
from app.billing.schemas import BILLING_PERIOD_FRESHNESS_MAX_AGE
from app.billing.stripe_client import (
    StripeCheckoutClient,
    StripeCheckoutError,
    StripePaymentMethodClient,
    StripePortalClient,
    StripePortalError,
    StripePriceClient,
    StripePriceError,
    StripeSubscriptionClient,
    StripeSubscriptionError,
)
from app.config import settings
from app.email import service as email_service
from app.idempotency import service as idempotency_service
from app.rbac.permissions import Permission, has_permission
from app.shared.exceptions import bad_request, conflict, forbidden
from app.tenants.models import Tenant

logger = logging.getLogger(__name__)

# A tenant in any of these statuses already has a live Stripe subscription that
# may still bill them, so a new checkout would mint a duplicate customer +
# subscription (double billing). Historical `incomplete` rows with a Stripe ID
# also require authoritative proof of a terminal state before re-subscribing.
# A safe re-subscription reuses the stored Stripe customer.
LIVE_SUBSCRIPTION_STATUSES = {"active", "trialing", "past_due", "unpaid"}
STANDARD_PLAN_NAME = "Standard Plan"
STANDARD_PLAN_AMOUNT_MINOR_UNITS = 29_900
STANDARD_PLAN_CURRENCY = "MXN"
STANDARD_PLAN_INTERVAL = "month"
BILLING_PERIOD_RESYNC_TTL = BILLING_PERIOD_FRESHNESS_MAX_AGE

# Stripe does not guarantee webhook delivery order. Watermarks are separated
# because subscription lifecycle and invoice payment events are independent
# streams. For equal timestamps, terminal/success states win conservatively;
# two different events of the same rank are ambiguous and trigger a bounded
# authoritative lookup instead of relying on arrival order or event-id sorting.
EVENT_FAMILY_LIFECYCLE = "lifecycle"
EVENT_FAMILY_PAYMENT = "payment"
EVENT_PRECEDENCE = {
    "checkout.session.completed": 10,
    "customer.subscription.created": 20,
    "customer.subscription.updated": 30,
    "customer.subscription.deleted": 40,
    "invoice.payment_failed": 10,
    "invoice.payment_succeeded": 20,
    "invoice.paid": 20,
}

checkout_client = StripeCheckoutClient()
price_client = StripePriceClient()
subscription_client = StripeSubscriptionClient()
portal_client = StripePortalClient()
payment_method_client = StripePaymentMethodClient()
WEBHOOK_TOLERANCE_SECONDS = 300
LIVE_MODE_CONFIGURATION_ERROR = "Stripe checkout is not configured for live mode"


def _now_utc() -> datetime:
    return datetime.now(UTC)


def _hash_payload(payload: dict[str, Any]) -> str:
    encoded = json.dumps(payload, sort_keys=True, default=str, separators=(",", ":"))
    return hashlib.sha256(encoded.encode()).hexdigest()


def _checkout_config(plan_code: str = "standard") -> tuple[str, str, str, str]:
    price_id = configured_price_id(plan_code)
    required = (
        settings.stripe_secret_key,
        price_id,
        settings.stripe_checkout_success_url,
        settings.stripe_checkout_cancel_url,
    )
    if not all(required):
        raise HTTPException(status_code=503, detail="Stripe checkout is not configured")
    assert settings.stripe_secret_key is not None
    assert price_id is not None
    assert settings.stripe_checkout_success_url is not None
    assert settings.stripe_checkout_cancel_url is not None
    _validate_live_checkout_configuration(secret_key=settings.stripe_secret_key)
    return (
        settings.stripe_secret_key,
        price_id,
        settings.stripe_checkout_success_url,
        settings.stripe_checkout_cancel_url,
    )


def _stripe_secret_key() -> str:
    if not settings.stripe_secret_key:
        raise HTTPException(status_code=503, detail="Stripe billing is not configured")
    return settings.stripe_secret_key


def _is_production() -> bool:
    return settings.app_env == "production"


def _requires_live_stripe() -> bool:
    return _is_production() and not settings.stripe_allow_test_mode_in_production


def _validate_live_checkout_configuration(*, secret_key: str) -> None:
    if _requires_live_stripe() and secret_key.startswith(("sk_test_", "rk_test_")):
        raise HTTPException(status_code=503, detail=LIVE_MODE_CONFIGURATION_ERROR)


def _validate_live_checkout_session(stripe_session: dict[str, Any]) -> None:
    if not _requires_live_stripe():
        return
    checkout_session_id = str(stripe_session.get("id") or "")
    checkout_url = str(stripe_session.get("url") or "")
    if (
        checkout_session_id.startswith("cs_test")
        or "cs_test" in checkout_url
        or "checkout.stripe.test" in checkout_url
    ):
        raise HTTPException(status_code=503, detail=LIVE_MODE_CONFIGURATION_ERROR)


def _validate_standard_price_configuration(
    *, secret_key: str, price_id: str, plan_code: str = "standard",
) -> None:
    try:
        price = price_client.retrieve_price(secret_key=secret_key, price_id=price_id)
    except StripePriceError as exc:
        raise HTTPException(status_code=502, detail="Stripe price validation failed") from exc

    plan = PLANS[plan_code]
    recurring = price.get("recurring") or {}
    currency = str(price.get("currency") or "").upper()
    if (
        price.get("active") is not True
        or price.get("unit_amount") != plan.amount_minor_units
        or currency != STANDARD_PLAN_CURRENCY
        or recurring.get("interval") != STANDARD_PLAN_INTERVAL
        or recurring.get("interval_count", 1) != 1
        or (plan.tax_inclusive is True and price.get("tax_behavior") != "inclusive")
        or (plan_code != "standard" and price.get("id") != price_id)
    ):
        raise HTTPException(
            status_code=503,
            detail=("Stripe Standard Plan price is misconfigured" if plan_code == "standard"
                    else "Stripe commercial plan price is misconfigured"),
        )


def _is_test_mode_webhook_secret(value: str | None) -> bool:
    return bool(value and value.startswith("whsec_test"))


def validate_webhook_secret_mode() -> None:
    """Reject explicit test-secret configuration markers at boot.

    Real Stripe signing secrets use opaque `whsec_` values in both modes, so
    this prefix guard cannot identify their environment. The signed Event's
    `livemode` is enforced in process_stripe_webhook before any writes. Both
    guards honor the explicit stripe_allow_test_mode_in_production opt-in.
    """
    if _requires_live_stripe() and _is_test_mode_webhook_secret(
        settings.stripe_webhook_secret
    ):
        raise RuntimeError("STRIPE_WEBHOOK_SECRET must use live mode in production")


def _webhook_secret() -> str:
    if not settings.stripe_webhook_secret:
        raise HTTPException(status_code=503, detail="Stripe webhook is not configured")
    return settings.stripe_webhook_secret


def _parse_signature_header(signature_header: str) -> tuple[int, list[str]]:
    timestamp: int | None = None
    signatures: list[str] = []
    for part in signature_header.split(","):
        key, _, value = part.partition("=")
        if key == "t":
            try:
                timestamp = int(value)
            except ValueError as exc:
                raise bad_request("Invalid Stripe signature") from exc
        elif key == "v1":
            signatures.append(value)
    if timestamp is None or not signatures:
        raise bad_request("Invalid Stripe signature")
    return timestamp, signatures


def verify_stripe_signature(
    *, payload: bytes, signature_header: str | None, secret: str | None = None
) -> None:
    if not signature_header:
        raise bad_request("Missing Stripe signature")
    secret = secret or _webhook_secret()
    timestamp, signatures = _parse_signature_header(signature_header)
    if abs(time.time() - timestamp) > WEBHOOK_TOLERANCE_SECONDS:
        raise bad_request("Invalid Stripe signature")
    # Sign the raw body bytes, as Stripe does. Malformed UTF-8 must be rejected
    # as a bad request instead of raising before signature verification.
    signed_payload = str(timestamp).encode() + b"." + payload
    expected = hmac.new(secret.encode(), signed_payload, hashlib.sha256).hexdigest()
    if not any(
        hmac.compare_digest(expected.encode(), signature.encode()) for signature in signatures
    ):
        raise bad_request("Invalid Stripe signature")


def _maybe_resync_period(db: Session, subscription: Subscription) -> None:
    """Best-effort authoritative refresh; a date-only refresh cannot renew access.

    Self-heals rows whose period has never been confirmed from Stripe, is
    missing, is stale, or has passed the backend TTL. Never raises: a read of
    the billing page must not depend on a live Stripe call succeeding.
    """
    if subscription.status not in {"active", "trialing"}:
        return
    if not subscription.stripe_subscription_id or not settings.stripe_secret_key:
        return
    now = _now_utc()
    current_end = subscription.current_period_end
    current_end_utc = current_end if current_end and current_end.tzinfo else (
        current_end.replace(tzinfo=UTC) if current_end else None
    )
    synced_at = subscription.stripe_period_synced_at
    synced_at_utc = synced_at if synced_at and synced_at.tzinfo else (
        synced_at.replace(tzinfo=UTC) if synced_at else None
    )
    needs_resync = (
        current_end_utc is None
        or current_end_utc <= now
        or synced_at_utc is None
        or synced_at_utc <= now - BILLING_PERIOD_RESYNC_TTL
        or (subscription.plan_code == "unknown"
            and is_tiered_tenant(db, subscription.tenant_id))
    )
    if not needs_resync:
        return
    try:
        refresh_subscription_access_snapshot(db, tenant_id=subscription.tenant_id)
    except (StripeSubscriptionError, HTTPException):
        # The recovery page stays available; access evaluation fails closed.
        return


def refresh_subscription_access_snapshot(db: Session, *, tenant_id: UUID) -> Subscription | None:
    repository.lock_billing_tenant(db, tenant_id=tenant_id)
    subscription = repository.lock_subscription_by_tenant(db, tenant_id=tenant_id)
    if subscription is None or not subscription.stripe_subscription_id:
        raise StripeSubscriptionError("Missing Stripe subscription mapping")
    live = _retrieve_authoritative_subscription(subscription.stripe_subscription_id)
    customer_id = subscription.stripe_customer_id or live.get("customer")
    if not isinstance(customer_id, str) or not customer_id:
        raise StripeSubscriptionError("Missing Stripe customer mapping")
    _validate_checkout_subscription(
        live, tenant_id=tenant_id, subscription_id=subscription.stripe_subscription_id,
        customer_id=customer_id, livemode=live.get("livemode"),
    )
    if live.get("status") == "active" and _extract_period(live)[1] is None:
        raise StripeSubscriptionError("Missing current Stripe subscription period")
    subscription = _upsert_subscription_from_stripe_object(
        db, tenant_id=tenant_id, stripe_object=live,
    )
    subscription.updated_at = _now_utc()
    identity_hash = hashlib.sha256(subscription.stripe_subscription_id.encode()).hexdigest()
    subscription.stripe_lifecycle_event_id = (
        "checkout-reconcile:" + identity_hash
    )
    subscription.stripe_lifecycle_event_type = "customer.subscription.updated"
    db.commit()
    return subscription


def get_subscription_status(db: Session, *, tenant_id: UUID, resync: bool = False) -> dict:
    subscription = repository.get_subscription_by_tenant(db, tenant_id=tenant_id)
    if resync and subscription is not None:
        _maybe_resync_period(db, subscription)
    access = get_billing_access_status(db, tenant_id=tenant_id)
    snapshot = build_plan_snapshot(db, tenant_id=tenant_id)
    plan_code = "standard"
    if is_tiered_tenant(db, tenant_id):
        if subscription and subscription.plan_code in PLANS:
            plan_code = subscription.plan_code
        elif snapshot["plan_code"] in PLANS:
            plan_code = snapshot["plan_code"]
    plan = PLANS[plan_code]
    unknown = snapshot["plan_code"] == "unknown"
    return {
        "plan": {
            "name": "Verificación pendiente" if unknown else plan.name,
            "amount_minor_units": (subscription.amount_minor_units if unknown and subscription
                                   else plan.amount_minor_units),
            "currency": STANDARD_PLAN_CURRENCY,
            "interval": STANDARD_PLAN_INTERVAL,
        },
        "subscription": subscription,
        "access": {**serialize_billing_access(access), **snapshot},
        "available_plans": available_plans(db, tenant_id=tenant_id),
        "tiered_pricing_enabled": tiered_pricing_enabled(),
        "portal_available": (
            _portal_configuration_id(db, tenant_id=tenant_id, subscription=subscription) is not None
        ),
    }


def _revalidate_checkout_actor(
    db: Session, *, tenant_id: UUID, user_id: UUID, session_id: UUID | None,
    cohort: str,
) -> None:
    # A durable reservation commits before HTTP. Re-read all authorization after
    # that boundary; ORM objects from the original request may now be stale.
    from app.account_lifecycle.models import AccountDeletionRequest
    from app.tenants.models import Tenant

    user = db.query(User).filter(User.id == user_id).populate_existing().first()
    member = (db.query(Membership).filter(
        Membership.user_id == user_id, Membership.tenant_id == tenant_id,
        Membership.is_active.is_(True),
    ).populate_existing().first())
    tenant = db.get(Tenant, tenant_id, populate_existing=True)
    if (user is None or not user.is_active or not user.is_email_verified or member is None
            or not has_permission(member.role, Permission.BILLING_MANAGE)):
        raise forbidden("Tu acceso cambió. Inicia sesión nuevamente para continuar.")
    if tenant is None or not tenant.is_active or tenant.billing_cohort != cohort:
        raise conflict("La contratación cambió. Actualiza la página antes de continuar.")
    deletion = db.query(AccountDeletionRequest.id).filter(
        AccountDeletionRequest.tenant_id == tenant_id, AccountDeletionRequest.status == "pending",
    ).first()
    if deletion is not None:
        raise conflict("Este negocio tiene una eliminación programada. Cancélala para contratar.")
    if session_id is not None:
        session = (db.query(UserSession).filter(UserSession.id == session_id)
                   .populate_existing().first())
        expiry = session.expires_at if session else None
        if expiry is not None and expiry.tzinfo is None:
            expiry = expiry.replace(tzinfo=UTC)
        if (session is None or session.user_id != user_id or session.tenant_id != tenant_id
                or session.revoked_at is not None or expiry is None or expiry <= _now_utc()):
            raise forbidden("Tu sesión cambió. Inicia sesión nuevamente para continuar.")


def _assert_checkout_can_start(db: Session, *, tenant_id: UUID) -> None:
    subscription = repository.lock_subscription_by_tenant(db, tenant_id=tenant_id)
    if subscription is None:
        return
    if has_complimentary_access(subscription):
        raise bad_request("Tenant already has complimentary access")
    courtesy_trial = subscription.status == "trialing" and not subscription.stripe_subscription_id
    if subscription.status in LIVE_SUBSCRIPTION_STATUSES and not courtesy_trial:
        raise bad_request("Tenant already has an active subscription")
    if subscription.stripe_subscription_id and subscription.status == "incomplete":
        # An incomplete subscription can still be paid: it is not proof that a
        # second checkout is safe, including pre-migration historical records.
        try:
            live = _retrieve_authoritative_subscription(subscription.stripe_subscription_id)
        except StripeSubscriptionError as exc:
            raise HTTPException(
                status_code=502, detail="No pudimos verificar la contratación.",
            ) from exc
        customer = subscription.stripe_customer_id
        if not customer:
            raise HTTPException(status_code=503, detail="No pudimos verificar la contratación.")
        _validate_checkout_subscription(
            live, tenant_id=tenant_id, subscription_id=subscription.stripe_subscription_id,
            customer_id=customer, livemode=live.get("livemode"),
        )
        if live.get("status") not in {"canceled", "incomplete_expired"}:
            raise conflict("Ya hay una contratación en proceso. Retómala antes de iniciar otra.")


def assert_checkout_resolved_for_account_purge(db: Session, *, tenant_id: UUID) -> None:
    """Read-only Stripe verification: never erase an uncertain or billable attempt."""
    repository.lock_billing_tenant(db, tenant_id=tenant_id)
    attempt = repository.lock_checkout_attempt(db, tenant_id=tenant_id)
    if attempt is None:
        return
    secret = settings.stripe_secret_key
    if (not attempt.stripe_session_id or not secret
            or attempt.credential_fingerprint != hashlib.sha256(secret.encode()).hexdigest()):
        raise StripeCheckoutError("Unresolved Checkout attempt blocks account purge")
    try:
        remote = checkout_client.retrieve_session(
            secret_key=secret, session_id=attempt.stripe_session_id,
        )
    except (StripeCheckoutError, TimeoutError, ValueError) as exc:
        raise StripeCheckoutError("Cannot verify Checkout attempt before account purge") from exc
    if (remote.get("id") != attempt.stripe_session_id or remote.get("mode") != "subscription"
            or _tenant_id_from_event_object(remote) != tenant_id
            or (_requires_live_stripe() and remote.get("livemode") is not True)):
        raise StripeCheckoutError("Invalid Checkout mapping blocks account purge")
    if remote.get("status") == "expired":
        attempt.status = "expired"
        db.flush()
        return
    if remote.get("status") != "complete":
        raise StripeCheckoutError("Billable Checkout attempt blocks account purge")
    subscription = repository.lock_subscription_by_tenant(db, tenant_id=tenant_id)
    if (subscription is None or remote.get("subscription") != subscription.stripe_subscription_id
            or remote.get("customer") != subscription.stripe_customer_id
            or not subscription.stripe_subscription_id or not subscription.stripe_customer_id):
        raise StripeCheckoutError("Unreconciled Checkout attempt blocks account purge")
    try:
        live = _retrieve_authoritative_subscription(subscription.stripe_subscription_id)
        _validate_checkout_subscription(
            live, tenant_id=tenant_id, subscription_id=subscription.stripe_subscription_id,
            customer_id=subscription.stripe_customer_id, livemode=remote.get("livemode"),
        )
    except (StripeSubscriptionError, HTTPException) as exc:
        raise StripeCheckoutError(
            "Cannot verify Checkout subscription before account purge",
        ) from exc
    if live.get("status") not in {"canceled", "incomplete_expired"}:
        raise StripeCheckoutError("Live Checkout subscription blocks account purge")
    attempt.status = "complete"
    db.flush()


def _tenant_checkout_attempt(
    db: Session, *, tenant_id: UUID, user_id: UUID, session_id: UUID | None,
    secret_key: str, plan_code: str, payload: dict[str, Any],
) -> dict[str, Any]:
    cohort = "tiered" if is_tiered_tenant(db, tenant_id) else "standard"
    fingerprint = hashlib.sha256(secret_key.encode()).hexdigest()
    attempt = repository.lock_checkout_attempt(db, tenant_id=tenant_id)
    fresh = attempt is None
    stripe_session = None
    if attempt is not None:
        if attempt.credential_fingerprint != fingerprint or attempt.billing_cohort != cohort:
            raise HTTPException(
                status_code=503, detail="Necesitamos verificar la contratación previa.",
            )
        if attempt.stripe_session_id:
            try:
                remote = checkout_client.retrieve_session(
                    secret_key=secret_key, session_id=attempt.stripe_session_id,
                )
            except (StripeCheckoutError, TimeoutError, ValueError) as exc:
                raise HTTPException(
                    status_code=502, detail="No pudimos verificar la contratación.",
                ) from exc
            if (remote.get("id") != attempt.stripe_session_id
                    or remote.get("mode") != "subscription"
                    or _tenant_id_from_event_object(remote) != tenant_id):
                raise HTTPException(status_code=503, detail="No pudimos verificar la contratación.")
            _validate_live_checkout_session(remote)
            if _requires_live_stripe() and remote.get("livemode") is not True:
                raise HTTPException(status_code=503, detail=LIVE_MODE_CONFIGURATION_ERROR)
            remote_status = remote.get("status")
            if remote_status not in {"open", "complete", "expired"}:
                raise HTTPException(status_code=503, detail="No pudimos verificar la contratación.")
            attempt.status = remote_status
            if remote_status == "complete":
                previous_attempt_id = attempt.id
                previous_session_id = attempt.stripe_session_id
                db.commit()  # Never lose evidence of a completed external effect.
                reconciled = reconcile_checkout_session(
                    db, tenant_id=tenant_id, user_id=user_id, session_id=previous_session_id,
                )
                repository.lock_billing_tenant(db, tenant_id=tenant_id)
                attempt = repository.lock_checkout_attempt(db, tenant_id=tenant_id)
                if attempt is None or attempt.id != previous_attempt_id:
                    raise conflict("La contratación cambió. Actualiza la página para continuar.")
                current = reconciled.get("subscription")
                if current is None or current.status not in {"canceled", "incomplete_expired"}:
                    raise conflict("Tu contratación ya se recibió. Revisa el estado de tu plan.")
                fresh = True
            elif remote_status == "expired":
                fresh = True
            else:
                stripe_session = {
                    "id": remote["id"],
                    "url": remote.get("url") or attempt.stripe_session_url,
                }
        if not fresh and attempt.request_payload.get("price_id") != payload["price_id"]:
            raise conflict("Ya hay una contratación en proceso. Retómala o espera a que venza.")
        if not fresh and not attempt.stripe_session_id:
            created_at = attempt.created_at
            if created_at.tzinfo is None:
                created_at = created_at.replace(tzinfo=UTC)
            if _now_utc() - created_at >= timedelta(hours=23):
                raise HTTPException(
                    status_code=503, detail="Necesitamos verificar la contratación previa.",
                )
    if fresh:
        _validate_standard_price_configuration(
            secret_key=secret_key, price_id=payload["price_id"], plan_code=plan_code,
        )
        if attempt is None:
            attempt = CheckoutAttempt(tenant_id=tenant_id)
            db.add(attempt)
        attempt.id = uuid4()
        attempt.request_payload = payload
        attempt.credential_fingerprint = fingerprint
        attempt.billing_cohort = cohort
        attempt.status = "uncertain"
        attempt.stripe_session_id = None
        attempt.stripe_session_url = None
        attempt.created_at = _now_utc()
        reserved_id = attempt.id
        db.commit()  # Reserve the immutable Stripe key BEFORE the external write.
        repository.lock_billing_tenant(db, tenant_id=tenant_id)
        attempt = repository.lock_checkout_attempt(db, tenant_id=tenant_id)
        if attempt is None or attempt.id != reserved_id:
            raise conflict("La contratación cambió. Actualiza la página para continuar.")
    assert attempt is not None
    _revalidate_checkout_actor(
        db, tenant_id=tenant_id, user_id=user_id, session_id=session_id, cohort=cohort,
    )
    _assert_checkout_can_start(db, tenant_id=tenant_id)
    if stripe_session is None:
        # All actors and browser keys share this durable Stripe key and exact
        # server payload. Unknown outcomes remain reserved across HTTP failures.
        try:
            stripe_session = checkout_client.create_checkout_session(
                secret_key=secret_key, **attempt.request_payload,
                idempotency_key=f"checkout:{tenant_id}:{attempt.id}",
            )
        except (StripeCheckoutError, TimeoutError, ValueError) as exc:
            raise HTTPException(status_code=502, detail="Stripe checkout failed") from exc
        _validate_live_checkout_session(stripe_session)
        if isinstance(stripe_session.get("id"), str) and stripe_session["id"]:
            attempt.stripe_session_id = stripe_session["id"]
        if isinstance(stripe_session.get("url"), str) and stripe_session["url"]:
            attempt.stripe_session_url = stripe_session["url"]
        if (attempt.stripe_session_id
                and stripe_session.get("status") in {"open", "complete", "expired"}):
            attempt.status = stripe_session["status"]
        reserved_id = attempt.id
        db.commit()  # Preserve even an incomplete response before returning an error.
        repository.lock_billing_tenant(db, tenant_id=tenant_id)
        attempt = repository.lock_checkout_attempt(db, tenant_id=tenant_id)
        if attempt is None or attempt.id != reserved_id:
            raise conflict("La contratación cambió. Actualiza la página para continuar.")
    _revalidate_checkout_actor(
        db, tenant_id=tenant_id, user_id=user_id, session_id=session_id, cohort=cohort,
    )
    _assert_checkout_can_start(db, tenant_id=tenant_id)
    if (not isinstance(stripe_session.get("url"), str) or not stripe_session["url"]
            or not isinstance(stripe_session.get("id"), str) or not stripe_session["id"]):
        raise HTTPException(status_code=502, detail="Stripe checkout response was incomplete")
    return {"checkout_url": stripe_session["url"], "checkout_session_id": stripe_session["id"]}


def create_checkout_session(
    db: Session,
    *,
    tenant_id: UUID,
    user_id: UUID,
    idempotency_key: str,
    plan_code: str | None = None,
    session_id: UUID | None = None,
) -> tuple[int, dict[str, Any]]:
    repository.lock_billing_tenant(db, tenant_id=tenant_id)
    _assert_checkout_can_start(db, tenant_id=tenant_id)
    subscription = repository.get_subscription_by_tenant(db, tenant_id=tenant_id)
    _revalidate_checkout_actor(
        db, tenant_id=tenant_id, user_id=user_id, session_id=session_id,
        cohort="tiered" if is_tiered_tenant(db, tenant_id) else "standard",
    )

    if is_tiered_tenant(db, tenant_id):
        if not tiered_pricing_enabled():
            raise HTTPException(status_code=503, detail="Commercial plans are not available")
        if plan_code not in {"esencial", "gestion"}:
            raise bad_request("Choose an available commercial plan")
    elif plan_code not in {None, "standard"}:
        raise bad_request("Existing Standard agreement cannot be changed through checkout")
    plan_code = plan_code or "standard"
    secret_key, price_id, success_url, cancel_url = (
        _checkout_config() if plan_code == "standard" else _checkout_config(plan_code)
    )
    payload = {
        "tenant_id": str(tenant_id),
        "user_id": str(user_id),
        "price_id": price_id,
    }
    request_hash = _hash_payload(payload)
    existing = idempotency_service.get(db, tenant_id=tenant_id, key=idempotency_key)
    if existing:
        existing = idempotency_service.claim(
            db, tenant_id=tenant_id, key=idempotency_key, request_hash=request_hash,
        )
        assert existing is not None
        return existing.response_status or 200, existing.response_body or {}

    response_body = _tenant_checkout_attempt(
        db, tenant_id=tenant_id, user_id=user_id, session_id=session_id,
        secret_key=secret_key, plan_code=plan_code,
        payload={"price_id": price_id, "success_url": success_url, "cancel_url": cancel_url,
                 "tenant_id": str(tenant_id), "user_id": str(user_id),
                 "customer": subscription.stripe_customer_id if subscription else None},
    )
    idempotency_service.claim(
        db, tenant_id=tenant_id, key=idempotency_key, request_hash=request_hash,
    )
    audit_service.log(
        db,
        action="billing.checkout_started",
        tenant_id=tenant_id,
        user_id=user_id,
        resource_type="checkout_session",
        changes={
            "checkout_session_id": response_body["checkout_session_id"],
            "price_id": price_id,
            "plan_name": PLANS[plan_code].name,
        },
    )
    idempotency_service.store(
        db,
        tenant_id=tenant_id,
        key=idempotency_key,
        request_hash=request_hash,
        response_status=201,
        response_body=response_body,
    )
    db.commit()
    return 201, response_body


def _portal_configuration_id(
    db: Session, *, tenant_id: UUID, subscription: Subscription | None,
) -> str | None:
    if (not settings.billing_portal_enabled or not settings.stripe_secret_key
            or subscription is None or not subscription.stripe_subscription_id
            or not subscription.stripe_customer_id or has_complimentary_access(subscription)):
        return None
    return (
        settings.stripe_tiered_portal_configuration_id if is_tiered_tenant(db, tenant_id)
        else settings.stripe_standard_portal_configuration_id
    )


def _validate_portal_configuration(
    configuration: dict, *, configuration_id: str, tiered: bool,
) -> None:
    if (configuration.get("id") != configuration_id or configuration.get("active") is not True
            or (_requires_live_stripe() and configuration.get("livemode") is not True)):
        raise HTTPException(status_code=503, detail="Billing portal configuration is not accepted")
    update = (configuration.get("features") or {}).get("subscription_update") or {}
    if not tiered:
        if update.get("enabled") is True:
            raise HTTPException(status_code=503, detail="Standard agreements must be preserved")
        return
    if update.get("enabled") is not True:
        return  # Payment-method recovery and invoice history need no tier changes.
    allowed_prices = {settings.stripe_esencial_price_id, settings.stripe_gestion_price_id}
    products = update.get("products") or []
    listed_prices = {price for product in products for price in product.get("prices") or []}
    # Stripe Portal schedules period-end downgrades only within one Product.
    # Listing valid Prices on separate Products does not make that flow supported.
    product_ids = {p["product"] for p in products if isinstance(p.get("product"), str)}
    one_product = len(product_ids) == 1 and all(
        isinstance(p.get("product"), str) and p["product"] for p in products
    )
    conditions = ((update.get("schedule_at_period_end") or {}).get("conditions") or [])
    if (not one_product or None in allowed_prices or len(allowed_prices) != 2
            or listed_prices != allowed_prices
            or set(update.get("default_allowed_updates") or []) != {"price"}
            or any((p.get("adjustable_quantity") or {}).get("enabled") is True for p in products)
            or update.get("proration_behavior") != "always_invoice"
            or not any(c.get("type") == "decreasing_item_amount" for c in conditions)):
        raise HTTPException(status_code=503, detail="Commercial plan changes are not accepted")


def create_portal_session(db: Session, *, tenant_id: UUID, user_id: UUID) -> dict[str, str]:
    subscription = repository.get_subscription_by_tenant(db, tenant_id=tenant_id)
    configuration_id = _portal_configuration_id(db, tenant_id=tenant_id, subscription=subscription)
    if configuration_id is None:
        raise HTTPException(status_code=503, detail="Billing portal is not available")
    assert subscription is not None and subscription.stripe_customer_id is not None
    secret_key = _stripe_secret_key()
    _validate_live_checkout_configuration(secret_key=secret_key)
    base = urlsplit(settings.frontend_url)
    if (base.scheme not in {"http", "https"} or not base.netloc or base.username or base.password
            or (_is_production() and base.scheme != "https")):
        raise HTTPException(status_code=503, detail="Billing return URL is not configured")
    return_url = f"{base.scheme}://{base.netloc}/settings/billing"
    try:
        configuration = portal_client.retrieve_configuration(
            secret_key=secret_key, configuration_id=configuration_id,
        )
        _validate_portal_configuration(
            configuration, configuration_id=configuration_id,
            tiered=is_tiered_tenant(db, tenant_id),
        )
        result = portal_client.create_session(
            secret_key=secret_key, customer_id=subscription.stripe_customer_id,
            configuration_id=configuration_id, return_url=return_url,
        )
    except StripePortalError as exc:
        raise HTTPException(status_code=502, detail="Billing portal could not be opened") from exc
    url = result.get("url")
    parsed_url = urlsplit(url) if isinstance(url, str) else None
    if (parsed_url is None or parsed_url.scheme != "https"
            or parsed_url.netloc != "billing.stripe.com"
            or result.get("customer") != subscription.stripe_customer_id
            or result.get("configuration") != configuration_id
            or (_requires_live_stripe() and result.get("livemode") is not True)):
        raise HTTPException(status_code=502, detail="Billing portal returned an invalid session")
    audit_service.log(
        db, action="billing.portal_opened", tenant_id=tenant_id, user_id=user_id,
        resource_type="subscription", resource_id=subscription.id,
    )
    db.commit()
    return {"portal_url": url}


def reconcile_checkout_session(
    db: Session,
    *,
    tenant_id: UUID,
    user_id: UUID,
    session_id: str,
) -> dict:
    """Recover a missed webhook from the current Stripe subscription state.

    A completed checkout is historical evidence, never a current entitlement.
    Serialize the authoritative lookup with webhooks, including the first row.
    """
    secret_key = _stripe_secret_key()
    _validate_live_checkout_configuration(secret_key=secret_key)
    try:
        stripe_session = checkout_client.retrieve_session(
            secret_key=secret_key, session_id=session_id
        )
    except StripeCheckoutError as exc:
        raise HTTPException(status_code=502, detail="Stripe session lookup failed") from exc

    # Tenant isolation: only ever act on a session this tenant owns.
    session_tenant_id = _tenant_id_from_event_object(stripe_session)
    if session_tenant_id is None or session_tenant_id != tenant_id:
        raise forbidden("Checkout session does not belong to this tenant")
    _validate_live_checkout_session(stripe_session)
    if _requires_live_stripe() and stripe_session.get("livemode") is not True:
        raise HTTPException(status_code=503, detail=LIVE_MODE_CONFIGURATION_ERROR)
    if stripe_session.get("id") != session_id or stripe_session.get("mode") != "subscription":
        raise bad_request("Invalid subscription checkout session")
    subscription_id = stripe_session.get("subscription")
    customer_id = stripe_session.get("customer")
    if stripe_session.get("status") != "complete":
        return get_subscription_status(db, tenant_id=tenant_id)
    if not isinstance(subscription_id, str) or not subscription_id:
        raise bad_request("Checkout session has no subscription")
    if not isinstance(customer_id, str) or not customer_id:
        raise bad_request("Checkout session has no customer")

    repository.lock_billing_tenant(db, tenant_id=tenant_id)
    existing = repository.lock_subscription_by_tenant(db, tenant_id=tenant_id)
    if existing and existing.stripe_customer_id not in {None, customer_id}:
        raise forbidden("Checkout customer does not belong to this tenant")
    try:
        live_subscription = _retrieve_authoritative_subscription(subscription_id)
        _validate_checkout_subscription(
            live_subscription, tenant_id=tenant_id,
            subscription_id=subscription_id, customer_id=customer_id,
            livemode=stripe_session.get("livemode"),
        )
        if existing and existing.stripe_subscription_id not in {None, subscription_id}:
            if not _can_replace_stripe_subscription(
                existing.stripe_subscription_id, live_subscription,
                tenant_id=tenant_id, customer_id=customer_id,
                livemode=stripe_session.get("livemode"),
            ):
                return get_subscription_status(db, tenant_id=tenant_id)
    except StripeSubscriptionError as exc:
        raise HTTPException(status_code=502, detail="Stripe subscription lookup failed") from exc

    already_active = bool(
        existing
        and existing.status in {"active", "trialing"}
        and existing.latest_checkout_session_id == session_id
    )
    subscription = _upsert_subscription_from_stripe_object(
        db, tenant_id=tenant_id, stripe_object=live_subscription
    )
    subscription.latest_checkout_session_id = session_id
    # Keep real event timestamps. The next delivery must refresh Stripe rather
    # than undo this authoritative snapshot with an older event payload.
    subscription.stripe_lifecycle_event_id = (
        f"checkout-reconcile:{hashlib.sha256(session_id.encode()).hexdigest()}"
    )
    subscription.stripe_lifecycle_event_type = "customer.subscription.updated"
    if not already_active and subscription.status in {"active", "trialing"}:
        audit_service.log(
            db,
            action="billing.subscription_activated",
            tenant_id=tenant_id,
            user_id=user_id,
            resource_type="subscription",
            resource_id=subscription.id,
            changes={
                "status": subscription.status,
                "checkout_session_id": stripe_session.get("id"),
                "source": "reconcile",
            },
        )
        _send_welcome_email_for_tenant(db, tenant_id=tenant_id)
    db.commit()
    return get_subscription_status(db, tenant_id=tenant_id)


def _validate_checkout_subscription(
    stripe_object: dict[str, Any], *, tenant_id: UUID,
    subscription_id: str, customer_id: str, livemode: Any,
) -> None:
    if (stripe_object.get("object") != "subscription"
            or stripe_object.get("id") != subscription_id
            or stripe_object.get("customer") != customer_id):
        raise forbidden("Stripe subscription does not match checkout")
    metadata_tenant = (stripe_object.get("metadata") or {}).get("tenant_id")
    if metadata_tenant is not None and str(metadata_tenant) != str(tenant_id):
        raise forbidden("Stripe subscription does not belong to this tenant")
    # Real Stripe objects always carry a boolean; do not infer mode from IDs.
    if (type(livemode) is not bool or type(stripe_object.get("livemode")) is not bool
            or stripe_object["livemode"] is not livemode
            or (_requires_live_stripe() and livemode is not True)):
        raise HTTPException(status_code=503, detail=LIVE_MODE_CONFIGURATION_ERROR)


def _can_replace_stripe_subscription(
    previous_id: str, next_subscription: dict[str, Any], *,
    tenant_id: UUID, customer_id: str, livemode: Any,
) -> bool:
    # Re-subscribing after cancellation is legitimate. Arrival order and a
    # historical event payload cannot establish which subscription is newer.
    previous = _retrieve_authoritative_subscription(previous_id)
    _validate_checkout_subscription(
        previous, tenant_id=tenant_id, subscription_id=previous_id,
        customer_id=customer_id, livemode=livemode,
    )
    previous_created = previous.get("created")
    next_created = next_subscription.get("created")
    return (
        previous.get("status") in {"canceled", "incomplete_expired"}
        and type(previous_created) is int
        and type(next_created) is int
        and 0 < previous_created < next_created
    )


def cancel_subscription(
    db: Session,
    *,
    tenant_id: UUID,
    user_id: UUID,
    commit: bool = True,
) -> dict:
    subscription = repository.get_subscription_by_tenant(db, tenant_id=tenant_id)
    if not subscription:
        return get_subscription_status(db, tenant_id=tenant_id) if commit else {}
    if subscription.cancel_at_period_end or subscription.status == "canceled":
        return get_subscription_status(db, tenant_id=tenant_id) if commit else {}
    if not subscription.stripe_subscription_id:
        raise bad_request("Subscription is missing Stripe subscription id")

    secret_key = _stripe_secret_key()
    try:
        stripe_subscription = subscription_client.update_cancel_at_period_end(
            secret_key=secret_key,
            stripe_subscription_id=subscription.stripe_subscription_id,
            idempotency_key=f"cancel:{tenant_id}:{subscription.stripe_subscription_id}",
        )
    except StripeSubscriptionError as exc:
        raise HTTPException(status_code=502, detail="Stripe cancellation failed") from exc

    subscription.cancel_at_period_end = _scheduled_cancellation_at_period_end(stripe_subscription)
    subscription.status = _subscription_status(stripe_subscription.get("status"))
    cancel_start, cancel_end = _extract_period(stripe_subscription)
    subscription.current_period_start = _timestamp(cancel_start)
    subscription.current_period_end = _timestamp(cancel_end)
    if cancel_end is not None:
        subscription.stripe_period_synced_at = _now_utc()
    subscription.canceled_at = _timestamp(stripe_subscription.get("canceled_at"))
    _set_watermark(
        subscription,
        family=EVENT_FAMILY_LIFECYCLE,
        created_at=_now_utc(),
        event_id=f"cancel-api:{subscription.stripe_subscription_id}",
        event_type="customer.subscription.updated",
    )
    audit_service.log(
        db,
        action="billing.subscription_cancel_requested",
        tenant_id=tenant_id,
        user_id=user_id,
        resource_type="subscription",
        resource_id=subscription.id,
        changes={
            "stripe_subscription_id": subscription.stripe_subscription_id,
            "cancel_at_period_end": subscription.cancel_at_period_end,
        },
    )
    if commit:
        db.commit()
        return get_subscription_status(db, tenant_id=tenant_id)
    db.flush()
    return {}


def _timestamp(value: Any) -> Any:
    if value is None:
        return None

    return datetime.fromtimestamp(int(value), tz=UTC)


def _extract_period(stripe_object: dict[str, Any]) -> tuple[Any, Any]:
    start = stripe_object.get("current_period_start")
    end = stripe_object.get("current_period_end")
    if start is None or end is None:
        items = stripe_object.get("items", {}).get("data", [])
        if items:
            first = items[0]
            if start is None:
                start = first.get("current_period_start")
            if end is None:
                end = first.get("current_period_end")
    return start, end


def _scheduled_cancellation_at_period_end(stripe_object: dict[str, Any]) -> bool:
    """Normalize Stripe's two representations without inventing a cancel date.

    A canceled_at timestamp can identify the request, rather than the service
    end. Only an explicit legacy flag or a future cancel_at matching this
    object's own billing boundary proves scheduled period-end cancellation.
    """
    if stripe_object.get("cancel_at_period_end") is True:
        return True
    cancel_at = stripe_object.get("cancel_at")
    if type(cancel_at) is not int:
        return False
    _, period_end = _extract_period(stripe_object)
    if type(period_end) is not int or cancel_at != period_end:
        return False
    try:
        return datetime.fromtimestamp(cancel_at, tz=UTC) > _now_utc()
    except (ValueError, OverflowError, OSError):
        return False


def _retrieve_live_period(stripe_subscription_id: str | None) -> tuple[Any, Any]:
    """Pull the authoritative billing period from the live Stripe subscription.

    Some payloads (notably ``checkout.session`` and, on recent API versions,
    invoices) don't carry ``current_period_*``. The subscription object is the
    single source of truth, so we fetch it directly. Returns ``(None, None)``
    when we lack the id/secret or the fetch fails, so callers can degrade
    gracefully without clobbering a known period.
    """
    if not stripe_subscription_id or not settings.stripe_secret_key:
        return None, None
    try:
        live_subscription = subscription_client.retrieve(
            secret_key=settings.stripe_secret_key,
            stripe_subscription_id=str(stripe_subscription_id),
        )
    except StripeSubscriptionError:
        return None, None
    return _extract_period(live_subscription)


def _subscription_status(stripe_status: str | None) -> str:
    if stripe_status in {
        "trialing", "active", "past_due", "canceled", "unpaid", "incomplete_expired",
    }:
        return stripe_status
    return "incomplete"


def _mark_subscription_past_due(
    subscription: Subscription, *, failed_at: datetime | None = None,
) -> None:
    now = datetime.now(UTC)
    subscription.status = "past_due"
    # A subscription lookup proves current debt, not when its first payment
    # failed. Polling/reconciling unknown historical debt must not mint grace.
    if subscription.past_due_at is None and failed_at is None:
        return
    first_failure = min(subscription.past_due_at or now, failed_at or now)
    subscription.past_due_at = first_failure
    deadline = first_failure + timedelta(days=min(
        settings.billing_grace_period_days, BILLING_MAX_GRACE_DAYS,
    ))
    subscription.grace_period_ends_at = min(subscription.grace_period_ends_at or deadline, deadline)


def _clear_subscription_past_due(subscription: Subscription) -> None:
    subscription.past_due_at = None
    subscription.grace_period_ends_at = None


def _invoice_confirms_plan(stripe_object: dict[str, Any], plan: CommercialPlan) -> bool:
    """A previously paid invoice is not proof that an upgraded item was paid."""
    invoice = stripe_object.get("latest_invoice")
    if (not isinstance(invoice, dict) or invoice.get("status") != "paid"
            or invoice.get("amount_remaining") != 0):
        return False
    subscription_id = stripe_object.get("id")
    invoice_subscription = invoice.get("subscription") or (
        (invoice.get("parent") or {}).get("subscription_details") or {}
    ).get("subscription")
    if (invoice_subscription != subscription_id
            or invoice.get("customer") != stripe_object.get("customer")):
        return False
    _, period_end = _extract_period(stripe_object)
    if type(period_end) is not int:
        return False
    for line in (invoice.get("lines") or {}).get("data") or []:
        price = line.get("price") or {}
        line_price_id = price.get("id") if isinstance(price, dict) else price
        line_price_id = line_price_id or (
            (line.get("pricing") or {}).get("price_details") or {}
        ).get("price")
        period = line.get("period") or {}
        if (line_price_id == configured_price_id(plan.code)
                and type(line.get("amount")) is int and line["amount"] > 0
                and type(period.get("end")) is int and period["end"] >= period_end
                and type(period.get("start")) is int
                and period["start"] <= int(_now_utc().timestamp())):
            return True
    return False


def _apply_commercial_plan(
    subscription: Subscription, stripe_object: dict[str, Any], *, new_subscription: bool,
) -> bool:
    items = (stripe_object.get("items") or {}).get("data") or []
    plan = None
    if (len(items) == 1 and not (stripe_object.get("items") or {}).get("has_more")
            and items[0].get("quantity", 1) == 1):
        plan = plan_for_price(items[0].get("price") or {})
    if plan is None or plan.code == "standard":
        subscription.plan_code = "unknown"
        return False
    previous = PLANS.get(subscription.plan_code or "unknown")
    paid = _invoice_confirms_plan(stripe_object, plan)
    trialing = stripe_object.get("status") == "trialing"
    changing = previous is None or previous.code != plan.code
    effective_until = subscription.plan_effective_until
    if effective_until and effective_until.tzinfo is None:
        effective_until = effective_until.replace(tzinfo=UTC)
    scheduled_downgrade = bool(
        changing and previous and previous.code in {"esencial", "gestion"}
        and plan.amount_minor_units < previous.amount_minor_units
        and effective_until and effective_until > _now_utc()
    )
    if changing and (scheduled_downgrade or stripe_object.get("pending_update")
                     or not (paid or trialing)):
        # Keep the last paid agreement. A newly seen unpaid item has no entitlement.
        if new_subscription or subscription.plan_code not in {"esencial", "gestion"}:
            subscription.plan_code = "unknown"
        return False
    subscription.plan_code = plan.code
    subscription.plan_name = plan.name
    if paid or trialing:
        subscription.plan_effective_until = _timestamp(_extract_period(stripe_object)[1])
    return True


def _upsert_subscription_from_stripe_object(
    db: Session,
    *,
    tenant_id: UUID,
    stripe_object: dict[str, Any],
    apply_status: bool = True,
) -> Subscription:
    stripe_subscription_id = stripe_object.get("subscription") or stripe_object.get("id")
    if not stripe_subscription_id:
        raise ValueError("Missing Stripe subscription id")
    subscription = repository.lock_subscription_by_tenant(db, tenant_id=tenant_id)
    new_subscription = subscription is None
    tiered = is_tiered_tenant(db, tenant_id)
    if tiered:
        # Signed events can be delayed. Financial items for a new cohort always
        # come from the current Stripe object, with latest_invoice expanded.
        live = _retrieve_authoritative_subscription(str(stripe_subscription_id))
        customer_id = (
            subscription.stripe_customer_id if subscription else stripe_object.get("customer")
        ) or live.get("customer")
        if not isinstance(customer_id, str) or not customer_id:
            raise StripeSubscriptionError("Missing Stripe customer mapping")
        _validate_checkout_subscription(
            live, tenant_id=tenant_id, subscription_id=str(stripe_subscription_id),
            customer_id=customer_id, livemode=live.get("livemode"),
        )
        stripe_object = live
    if not subscription:
        subscription = Subscription(tenant_id=tenant_id)
        db.add(subscription)

    apply_price = not tiered or _apply_commercial_plan(
        subscription, stripe_object, new_subscription=new_subscription,
    )

    subscription.stripe_customer_id = stripe_object.get("customer")
    subscription.stripe_subscription_id = stripe_subscription_id
    subscription.latest_checkout_session_id = (
        stripe_object.get("id")
        if stripe_object.get("object") == "checkout.session"
        else subscription.latest_checkout_session_id
    )
    if apply_status:
        if stripe_object.get("object") == "checkout.session":
            subscription.status = "active"
        else:
            subscription.status = _subscription_status(stripe_object.get("status"))
    period_start, period_end = _extract_period(stripe_object)
    if period_start is None or period_end is None:
        # The object lacks the period (e.g. checkout.session, or invoices on
        # API 2026-04-22.dahlia). Fetch the live subscription so we store the
        # real renewal date instead of leaving/overwriting it with None.
        live_start, live_end = _retrieve_live_period(stripe_subscription_id)
        period_start = period_start if period_start is not None else live_start
        period_end = period_end if period_end is not None else live_end
    # Never clobber a known period with None: keep the last good value when a
    # period-less event arrives out of order.
    if period_start is not None:
        subscription.current_period_start = _timestamp(period_start)
    if period_end is not None:
        subscription.current_period_end = _timestamp(period_end)
        subscription.stripe_period_synced_at = _now_utc()
    subscription.trial_ends_at = _timestamp(stripe_object.get("trial_end"))
    subscription.cancel_at_period_end = _scheduled_cancellation_at_period_end(stripe_object)
    subscription.canceled_at = _timestamp(stripe_object.get("canceled_at"))
    if apply_status:
        if subscription.status == "past_due":
            _mark_subscription_past_due(subscription)
        if subscription.status in {"active", "trialing"}:
            _clear_subscription_past_due(subscription)
    items = stripe_object.get("items", {}).get("data", [])
    if items and (apply_price or subscription.plan_code == "unknown"):
        price = items[0].get("price", {})
        subscription.stripe_price_id = price.get("id")
        if price.get("unit_amount") is not None:
            subscription.amount_minor_units = int(price["unit_amount"])
        if price.get("currency"):
            subscription.currency = str(price["currency"]).upper()
    db.flush()
    return subscription


def _owner_email_for_tenant(db: Session, *, tenant_id: UUID) -> str | None:
    owner = (
        db.query(User)
        .join(Membership, Membership.user_id == User.id)
        .filter(
            Membership.tenant_id == tenant_id,
            Membership.role == "owner",
            Membership.is_active.is_(True),
            User.is_active.is_(True),
        )
        .order_by(Membership.created_at.asc())
        .first()
    )
    return owner.email if owner else None


def _send_welcome_email_for_tenant(db: Session, *, tenant_id: UUID) -> None:
    # Stripe active alone is insufficient for a tiered agreement. Do not claim
    # activation while the authoritative Price/payment evidence is unresolved.
    # The snapshot refreshes the local subscription. Production disables
    # autoflush: persist pending watermarks before that read can discard them.
    # This stays inside the webhook transaction and never commits it.
    db.flush()
    if build_plan_snapshot(db, tenant_id=tenant_id)["plan_code"] == "unknown":
        return
    email = _owner_email_for_tenant(db, tenant_id=tenant_id)
    if not email:
        return
    email_service.send_welcome_email(to=email)


def _send_payment_receipt_for_tenant(
    db: Session,
    *,
    tenant_id: UUID,
    invoice_object: dict[str, Any],
) -> None:
    email = _owner_email_for_tenant(db, tenant_id=tenant_id)
    if not email:
        return
    amount_minor = invoice_object.get("amount_paid")
    if amount_minor is None:
        amount_minor = invoice_object.get("amount_due") or 0
    currency = str(invoice_object.get("currency") or STANDARD_PLAN_CURRENCY).upper()
    invoice_number = invoice_object.get("number") or invoice_object.get("id")
    invoice_url = (
        invoice_object.get("hosted_invoice_url")
        or invoice_object.get("invoice_pdf")
    )
    period_end_ts = invoice_object.get("period_end")
    if not period_end_ts:
        lines_data = (invoice_object.get("lines") or {}).get("data") or []
        if lines_data:
            period_end_ts = (lines_data[0].get("period") or {}).get("end")
    period_end_iso: str | None = None
    if period_end_ts:
        try:
            period_end_iso = datetime.fromtimestamp(int(period_end_ts), tz=UTC).strftime(
                "%Y-%m-%d"
            )
        except (TypeError, ValueError):
            period_end_iso = None
    email_service.send_payment_receipt_email(
        to=email,
        amount_minor_units=int(amount_minor),
        currency=currency,
        invoice_number=str(invoice_number) if invoice_number else None,
        invoice_url=str(invoice_url) if invoice_url else None,
        period_end_iso=period_end_iso,
    )


_MONTHS_ES = (
    "enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto",
    "septiembre", "octubre", "noviembre", "diciembre",
)


def _local_deadline_text(db: Session, *, tenant_id: UUID, deadline: datetime) -> str:
    from app.shared.timezone import tenant_timezone

    aware = deadline if deadline.tzinfo else deadline.replace(tzinfo=UTC)
    local = aware.astimezone(tenant_timezone(db, tenant_id=tenant_id))
    return f"{local.day} de {_MONTHS_ES[local.month - 1]} de {local.year}, {local:%H:%M} h"


def _prepare_payment_failed_notice(
    db: Session,
    *,
    tenant_id: UUID,
    invoice_object: dict[str, Any],
    subscription: Subscription,
) -> Callable[[], bool] | None:
    """Read the notice data under the billing transaction and defer delivery."""
    try:
        deadline = subscription.grace_period_ends_at
        if subscription.status != "past_due" or deadline is None:
            return None
        aware_deadline = deadline if deadline.tzinfo else deadline.replace(tzinfo=UTC)
        if aware_deadline <= _now_utc():
            return None
        # A read failure must never invalidate the signed event or the grace window.
        with db.begin_nested():
            email = _owner_email_for_tenant(db, tenant_id=tenant_id)
            grace_ends_text = _local_deadline_text(db, tenant_id=tenant_id, deadline=aware_deadline)
        if not email:
            return None
        amount_minor = invoice_object.get("amount_remaining")
        if type(amount_minor) is not int or amount_minor <= 0:
            amount_minor = invoice_object.get("amount_due")
        currency = str(invoice_object.get("currency") or STANDARD_PLAN_CURRENCY).upper()
        invoice_number = invoice_object.get("number") or invoice_object.get("id")
        return partial(
            email_service.send_payment_failed_email,
            to=email,
            amount_minor_units=amount_minor if type(amount_minor) is int else None,
            currency=currency,
            grace_ends_text=grace_ends_text,
            invoice_number=str(invoice_number) if invoice_number else None,
        )
    except Exception:
        # Never log provider payloads, recipients or invoice contents.
        logger.error("billing.payment_failed_notice.error reason=preparation")
        return None


def _tenant_id_from_event_object(stripe_object: dict[str, Any]) -> UUID | None:
    metadata = stripe_object.get("metadata") or {}
    tenant_id = metadata.get("tenant_id")
    if not tenant_id:
        return None
    try:
        return UUID(str(tenant_id))
    except ValueError:
        return None


def _tenant_id_from_related_subscription(
    db: Session, *, event_type: str, stripe_object: dict[str, Any]
) -> UUID | None:
    """Resolve the tenant from the local subscription row when metadata is absent.

    Production ``customer.subscription.*`` events carry the subscription id in
    ``id`` (not ``subscription``), so map via that id. Invoice events keep the
    existing ``subscription`` / ``parent.subscription_details.subscription``
    resolution. Returns None when no local subscription matches.
    """
    if event_type.startswith("customer.subscription."):
        related_subscription_id = stripe_object.get("id")
    else:
        related_subscription_id = stripe_object.get("subscription") or (
            (stripe_object.get("parent") or {})
            .get("subscription_details", {})
            .get("subscription")
        )
    if not related_subscription_id:
        return None
    subscription = repository.get_subscription_by_stripe_id(
        db, stripe_subscription_id=str(related_subscription_id)
    )
    return subscription.tenant_id if subscription else None


def _initial_paid_invoice_subscription(
    db: Session, *, event_type: str, event_payload: dict[str, Any],
    stripe_object: dict[str, Any], tenant_id: UUID | None,
) -> tuple[UUID | None, dict[str, Any] | None]:
    """A paid invoice can arrive before either event that creates its mapping.

    Resolve ownership from Stripe itself, never from an unverified customer or
    an invoice's missing metadata. Existing provider mappings keep the normal
    ordering/replacement path. Provider failure remains retryable, not ignored.
    """
    if event_type not in {"invoice.paid", "invoice.payment_succeeded"}:
        return tenant_id, None
    subscription_id = _stripe_subscription_id(event_type=event_type, stripe_object=stripe_object)
    customer_id = stripe_object.get("customer")
    mode = event_payload.get("livemode")
    if (not subscription_id or not isinstance(customer_id, str) or not customer_id
            or type(mode) is not bool or type(stripe_object.get("livemode")) is not bool
            or not settings.stripe_secret_key
    ):
        return tenant_id, None
    if stripe_object["livemode"] is not mode:
        raise bad_request("Stripe invoice mode does not match its event")
    mapped = repository.get_subscription_by_stripe_id(db, stripe_subscription_id=subscription_id)
    if mapped is not None:
        # The lifecycle transaction may have committed after the caller's
        # first owner lookup. Reuse the mapping now visible instead of keeping
        # that earlier None and permanently ignoring a valid paid invoice.
        if tenant_id is not None and mapped.tenant_id != tenant_id:
            raise forbidden("Stripe invoice does not belong to this tenant")
        if mapped.stripe_customer_id not in {None, customer_id}:
            raise forbidden("Stripe invoice customer does not belong to this tenant")
        return mapped.tenant_id, None
    source = _retrieve_authoritative_subscription(subscription_id)
    owner = _tenant_id_from_event_object(source)
    if owner is None:
        return None, None
    if tenant_id is not None and tenant_id != owner:
        raise forbidden("Stripe invoice does not belong to this tenant")
    if db.get(Tenant, owner) is None:
        return None, None
    _validate_checkout_subscription(source, tenant_id=owner, subscription_id=subscription_id,
                                    customer_id=customer_id, livemode=mode)
    return owner, source


def _mark_event(
    event: WebhookEvent,
    *,
    status: str,
    tenant_id: UUID | None = None,
    error_reason: str | None = None,
) -> None:
    from datetime import UTC, datetime

    event.processing_status = status
    event.tenant_id = tenant_id
    event.error_reason = error_reason
    event.process_attempts += 1
    event.processed_at = datetime.now(UTC)


def _event_created_at(event_payload: dict[str, Any]) -> datetime | None:
    value = event_payload.get("created")
    if value is None:
        return None
    try:
        return datetime.fromtimestamp(int(value), tz=UTC)
    except (TypeError, ValueError, OSError):
        return None


def _event_family(event_type: str) -> str | None:
    if event_type in {
        "checkout.session.completed",
        "customer.subscription.created",
        "customer.subscription.updated",
        "customer.subscription.deleted",
    }:
        return EVENT_FAMILY_LIFECYCLE
    if event_type in {"invoice.paid", "invoice.payment_succeeded", "invoice.payment_failed"}:
        return EVENT_FAMILY_PAYMENT
    return None


def _watermark(
    subscription: Subscription, *, family: str
) -> tuple[datetime | None, str | None, str | None]:
    if family == EVENT_FAMILY_LIFECYCLE:
        return (
            subscription.stripe_lifecycle_watermark_at,
            subscription.stripe_lifecycle_event_id,
            subscription.stripe_lifecycle_event_type,
        )
    return (
        subscription.stripe_payment_watermark_at,
        subscription.stripe_payment_event_id,
        subscription.stripe_payment_event_type,
    )


def _set_watermark(
    subscription: Subscription,
    *,
    family: str,
    created_at: datetime | None,
    event_id: str,
    event_type: str,
) -> None:
    if created_at is None:
        return
    if family == EVENT_FAMILY_LIFECYCLE:
        subscription.stripe_lifecycle_watermark_at = created_at
        subscription.stripe_lifecycle_event_id = event_id
        subscription.stripe_lifecycle_event_type = event_type
    else:
        subscription.stripe_payment_watermark_at = created_at
        subscription.stripe_payment_event_id = event_id
        subscription.stripe_payment_event_type = event_type


def _temporal_decision(
    subscription: Subscription,
    *,
    family: str,
    event_created_at: datetime | None,
    event_id: str,
    event_type: str,
) -> str:
    if (subscription.stripe_lifecycle_event_id or "").startswith("checkout-reconcile:"):
        return "reconcile"
    watermark_at, watermark_id, watermark_type = _watermark(subscription, family=family)
    if watermark_at is None:
        return "accept"
    if event_created_at is None:
        return "reconcile"
    watermark_at = watermark_at if watermark_at.tzinfo else watermark_at.replace(tzinfo=UTC)
    if event_created_at > watermark_at:
        return "accept"
    if event_created_at < watermark_at:
        return "stale"
    if event_id == watermark_id:
        return "stale"
    incoming_rank = EVENT_PRECEDENCE[event_type]
    stored_rank = EVENT_PRECEDENCE.get(watermark_type or "", -1)
    if incoming_rank > stored_rank:
        return "accept"
    if incoming_rank < stored_rank:
        return "stale"
    return "reconcile"


def _status_temporal_decision(
    subscription: Subscription,
    *,
    family: str,
    event_created_at: datetime | None,
    event_id: str,
    event_type: str,
) -> str:
    """Order writes to shared subscription status across both event streams."""
    watermarks: list[tuple[datetime, str, str | None, str | None]] = []
    for candidate_family in (EVENT_FAMILY_LIFECYCLE, EVENT_FAMILY_PAYMENT):
        watermark_at, watermark_id, watermark_type = _watermark(
            subscription, family=candidate_family
        )
        if watermark_at is None:
            continue
        normalized_at = (
            watermark_at if watermark_at.tzinfo else watermark_at.replace(tzinfo=UTC)
        )
        watermarks.append(
            (normalized_at, candidate_family, watermark_id, watermark_type)
        )
    if not watermarks:
        return "accept"
    if event_created_at is None:
        return "reconcile"

    latest_at = max(item[0] for item in watermarks)
    if event_created_at > latest_at:
        return "accept"
    if event_created_at < latest_at:
        return "stale"

    latest = [item for item in watermarks if item[0] == latest_at]
    if any(event_id == item[2] for item in latest):
        return "stale"
    if len(latest) == 1 and latest[0][1] == family:
        incoming_rank = EVENT_PRECEDENCE[event_type]
        stored_rank = EVENT_PRECEDENCE.get(latest[0][3] or "", -1)
        if incoming_rank > stored_rank:
            return "accept"
        if incoming_rank < stored_rank:
            return "stale"
    # Equal timestamps from different streams have no safe local ordering.
    return "reconcile"


def _stripe_subscription_id(*, event_type: str, stripe_object: dict[str, Any]) -> str | None:
    if event_type.startswith("customer.subscription."):
        value = stripe_object.get("id")
    else:
        value = stripe_object.get("subscription") or (
            (stripe_object.get("parent") or {})
            .get("subscription_details", {})
            .get("subscription")
        )
    return str(value) if value else None


def _retrieve_authoritative_subscription(stripe_subscription_id: str) -> dict[str, Any]:
    if not settings.stripe_secret_key:
        raise StripeSubscriptionError("Stripe billing is not configured")
    return subscription_client.retrieve(
        secret_key=settings.stripe_secret_key,
        stripe_subscription_id=stripe_subscription_id,
    )


def _reconcile_ambiguous_event(
    db: Session,
    *,
    tenant_id: UUID,
    subscription: Subscription,
    family: str,
    event_id: str,
    event_type: str,
    event_created_at: datetime | None,
    stripe_object: dict[str, Any],
    live_subscription: dict[str, Any] | None = None,
) -> Subscription:
    subscription_id = _stripe_subscription_id(
        event_type=event_type, stripe_object=stripe_object
    ) or subscription.stripe_subscription_id
    if not subscription_id:
        raise StripeSubscriptionError("Missing Stripe subscription id for reconciliation")
    if live_subscription is None:
        live_subscription = _retrieve_authoritative_subscription(subscription_id)
    previous_status = subscription.status
    replacing_subscription = subscription.stripe_subscription_id != subscription_id
    subscription = _upsert_subscription_from_stripe_object(
        db, tenant_id=tenant_id, stripe_object=live_subscription
    )
    if replacing_subscription:
        # The previous subscription's invoice stream cannot order the new one.
        subscription.stripe_payment_watermark_at = None
        subscription.stripe_payment_event_id = None
        subscription.stripe_payment_event_type = None
    reconciled_at = _now_utc()
    if event_created_at is not None and event_created_at > reconciled_at:
        reconciled_at = event_created_at
    _set_watermark(
        subscription,
        family=family,
        created_at=reconciled_at,
        event_id=f"authoritative:{event_id}",
        event_type=event_type,
    )
    logger.warning(
        "billing.webhook.divergence_reconciled event_type=%s stripe_event_id=%s "
        "previous_status=%s authoritative_status=%s",
        event_type,
        event_id,
        previous_status,
        subscription.status,
    )
    return subscription


def _ignore_stale_event(
    event: WebhookEvent,
    *,
    tenant_id: UUID,
    family: str,
    event_created_at: datetime | None,
) -> dict[str, str]:
    reason = f"stale_{family}_event"
    logger.info(
        "billing.webhook.stale_ignored event_type=%s stripe_event_id=%s event_created=%s",
        event.event_type,
        event.stripe_event_id,
        event_created_at.isoformat() if event_created_at else None,
    )
    _mark_event(event, status="ignored", tenant_id=tenant_id, error_reason=reason)
    return {"status": "ignored"}


def _process_temporal_event(
    db: Session,
    *,
    event: WebhookEvent,
    event_payload: dict[str, Any],
    stripe_object: dict[str, Any],
    tenant_id: UUID,
    after_commit: list[Callable[[], bool]],
    initial_subscription: dict[str, Any] | None = None,
) -> dict[str, str]:
    event_type = event.event_type
    event_id = event.stripe_event_id
    family = _event_family(event_type)
    assert family is not None

    repository.lock_billing_tenant(db, tenant_id=tenant_id)
    subscription = repository.lock_subscription_by_tenant(db, tenant_id=tenant_id)
    # A failed-payment notice belongs to the event that opens a past-due episode.
    prior_past_due_at = subscription.past_due_at if subscription is not None else None
    if initial_subscription is not None and (
        subscription is None or not subscription.stripe_subscription_id
    ):
        if (subscription is not None and subscription.stripe_customer_id
                not in {None, initial_subscription["customer"]}):
            raise forbidden("Stripe invoice customer does not belong to this tenant")
        subscription = _upsert_subscription_from_stripe_object(
            db, tenant_id=tenant_id, stripe_object=initial_subscription,
        )
    replacement = None
    incoming_subscription_id = _stripe_subscription_id(
        event_type=event_type, stripe_object=stripe_object,
    )
    if (subscription is not None and subscription.stripe_subscription_id
            and incoming_subscription_id not in {None, subscription.stripe_subscription_id}):
        if family == EVENT_FAMILY_LIFECYCLE:
            assert incoming_subscription_id is not None
            candidate = _retrieve_authoritative_subscription(incoming_subscription_id)
            customer_id = subscription.stripe_customer_id or candidate.get("customer")
            if not isinstance(customer_id, str) or not customer_id:
                raise forbidden("Stripe subscription has no customer")
            _validate_checkout_subscription(
                candidate, tenant_id=tenant_id, subscription_id=incoming_subscription_id,
                customer_id=customer_id, livemode=candidate.get("livemode"),
            )
            if _can_replace_stripe_subscription(
                subscription.stripe_subscription_id, candidate, tenant_id=tenant_id,
                customer_id=customer_id, livemode=candidate.get("livemode"),
            ):
                replacement = candidate
        if replacement is None:
            _mark_event(event, status="ignored", tenant_id=tenant_id,
                        error_reason="superseded_subscription")
            return {"status": "ignored"}
    if subscription is None and family == EVENT_FAMILY_PAYMENT:
        if event_type in {"invoice.paid", "invoice.payment_succeeded"}:
            _send_payment_receipt_for_tenant(
                db, tenant_id=tenant_id, invoice_object=stripe_object
            )
            audit_service.log(
                db,
                action="billing.payment_succeeded",
                tenant_id=tenant_id,
                resource_type="subscription",
                changes={"stripe_event_id": event_id},
            )
            _mark_event(event, status="processed", tenant_id=tenant_id)
            return {"status": "processed"}
        _mark_event(
            event,
            status="ignored",
            tenant_id=tenant_id,
            error_reason="Missing subscription mapping",
        )
        return {"status": "ignored"}

    event_created_at = _event_created_at(event_payload)
    decision = (
        _temporal_decision(
            subscription,
            family=family,
            event_created_at=event_created_at,
            event_id=event_id,
            event_type=event_type,
        )
        if subscription is not None
        else "accept"
    )
    if replacement is not None:
        decision = "reconcile"
    if decision == "stale":
        return _ignore_stale_event(
            event,
            tenant_id=tenant_id,
            family=family,
            event_created_at=event_created_at,
        )

    status_decision = (
        _status_temporal_decision(
            subscription,
            family=family,
            event_created_at=event_created_at,
            event_id=event_id,
            event_type=event_type,
        )
        if subscription is not None
        else "accept"
    )
    # An invoice confirms a payment attempt, not that a terminal subscription
    # became active again. Consult the subscription source of truth before a
    # newer payment changes a locally canceled entitlement.
    payment_might_restore_canceled = (
        family == EVENT_FAMILY_PAYMENT
        and subscription is not None
        and subscription.status == "canceled"
        and status_decision == "accept"
    )
    cancellation_conflicts_with_newer_payment = (
        event_type == "customer.subscription.deleted"
        and status_decision == "stale"
    )
    if payment_might_restore_canceled or cancellation_conflicts_with_newer_payment:
        status_decision = "reconcile"

    reconciled = decision == "reconcile" or status_decision == "reconcile"
    status_applied = status_decision != "stale"
    if reconciled:
        assert subscription is not None
        subscription = _reconcile_ambiguous_event(
            db,
            tenant_id=tenant_id,
            subscription=subscription,
            family=family,
            event_id=event_id,
            event_type=event_type,
            event_created_at=event_created_at,
            stripe_object=stripe_object,
            live_subscription=replacement,
        )
    elif family == EVENT_FAMILY_LIFECYCLE:
        object_to_apply = dict(stripe_object)
        if event_type == "customer.subscription.deleted":
            object_to_apply["status"] = "canceled"
        subscription = _upsert_subscription_from_stripe_object(
            db,
            tenant_id=tenant_id,
            stripe_object=object_to_apply,
            apply_status=status_applied,
        )
        _set_watermark(
            subscription,
            family=family,
            created_at=event_created_at,
            event_id=event_id,
            event_type=event_type,
        )

    assert subscription is not None
    if family == EVENT_FAMILY_LIFECYCLE:
        if event_type == "checkout.session.completed":
            action = "billing.subscription_activated"
            if subscription.status == "active":
                _send_welcome_email_for_tenant(db, tenant_id=tenant_id)
        elif event_type == "customer.subscription.deleted":
            action = "billing.subscription_canceled"
        else:
            action = "billing.subscription_status_updated"
    else:
        payment_succeeded = event_type in {"invoice.paid", "invoice.payment_succeeded"}
        if payment_succeeded and is_tiered_tenant(db, tenant_id) and not reconciled:
            # An invoice paid after an item update must converge the paid plan too,
            # including when the earlier lifecycle event preserved a pending upgrade.
            live = _retrieve_authoritative_subscription(subscription.stripe_subscription_id)
            subscription = _upsert_subscription_from_stripe_object(
                db, tenant_id=tenant_id, stripe_object=live, apply_status=status_applied,
            )
        # Stripe increments attempt_count on retries. Only the signed first
        # attempt's own event timestamp can establish a new 48-hour window.
        first_failure_at = (
            event_created_at
            if type(stripe_object.get("attempt_count")) is int
            and stripe_object["attempt_count"] == 1
            and type(event_payload.get("created")) is int
            and event_payload["created"] > 0
            else None
        )
        if not reconciled and status_applied and event_type == "invoice.payment_failed":
            _mark_subscription_past_due(subscription, failed_at=first_failure_at)
        elif (reconciled and event_type == "invoice.payment_failed"
              and subscription.status == "past_due" and first_failure_at is not None):
            _mark_subscription_past_due(subscription, failed_at=first_failure_at)
        elif not reconciled and status_applied and payment_succeeded:
            subscription.status = "active"
            _clear_subscription_past_due(subscription)
        if not reconciled and payment_succeeded:
            period_start, period_end = _retrieve_live_period(
                subscription.stripe_subscription_id
            )
            if period_start is not None:
                subscription.current_period_start = _timestamp(period_start)
            if period_end is not None:
                subscription.current_period_end = _timestamp(period_end)
                subscription.stripe_period_synced_at = _now_utc()
        if not reconciled:
            _set_watermark(
                subscription,
                family=family,
                created_at=event_created_at,
                event_id=event_id,
                event_type=event_type,
            )
        if payment_succeeded:
            _send_payment_receipt_for_tenant(
                db, tenant_id=tenant_id, invoice_object=stripe_object
            )
            if (stripe_object.get("billing_reason") == "subscription_create"
                    and subscription.status == "active"):
                _send_welcome_email_for_tenant(db, tenant_id=tenant_id)
        if (event_type == "invoice.payment_failed" and prior_past_due_at is None
                and subscription.past_due_at is not None):
            notice = _prepare_payment_failed_notice(
                db, tenant_id=tenant_id, invoice_object=stripe_object,
                subscription=subscription,
            )
            if notice is not None:
                after_commit.append(notice)
        action = (
            "billing.payment_failed"
            if event_type == "invoice.payment_failed"
            else "billing.payment_succeeded"
        )

    audit_service.log(
        db,
        action=action,
        tenant_id=tenant_id,
        resource_type="subscription",
        resource_id=subscription.id,
        changes={"status": subscription.status, "stripe_event_id": event_id},
    )
    _mark_event(event, status="processed", tenant_id=tenant_id)
    return {"status": "processed"}


def _process_customer_default_payment(
    db: Session,
    *,
    event: WebhookEvent,
    event_payload: dict[str, Any],
    stripe_object: dict[str, Any],
) -> dict[str, str]:
    """Apply the owner's Customer default only to this Kova subscription.

    A Portal card save changes invoice_settings, while Checkout may have left a
    subscription override. Read current provider state rather than replaying an
    old webhook card. This handler never updates a login email or entitlements.
    """
    previous = (event_payload.get("data") or {}).get("previous_attributes") or {}
    invoice_change = previous.get("invoice_settings") if isinstance(previous, dict) else None
    customer_id = stripe_object.get("id")
    if (
        not isinstance(invoice_change, dict)
        or "default_payment_method" not in invoice_change
        or stripe_object.get("object") != "customer"
        or not isinstance(customer_id, str)
        or not re.fullmatch(r"cus_[A-Za-z0-9]+", customer_id)
    ):
        _mark_event(event, status="ignored", error_reason="No customer default payment change")
        return {"status": "ignored"}
    owned = repository.get_subscription_by_customer_id(db, customer_id=customer_id)
    if owned is None:
        _mark_event(event, status="ignored", error_reason="Unknown billing customer")
        return {"status": "ignored"}
    tenant_id = owned.tenant_id
    repository.lock_billing_tenant(db, tenant_id=tenant_id)
    owned = repository.lock_subscription_by_tenant(db, tenant_id=tenant_id)
    if owned is None or owned.stripe_customer_id != customer_id or not owned.stripe_subscription_id:
        raise forbidden("Billing customer mapping changed")
    mode = event_payload.get("livemode")
    if type(mode) is not bool or stripe_object.get("livemode") is not mode:
        raise forbidden("Invalid billing customer mode")
    secret_key = _stripe_secret_key()
    customer = payment_method_client.retrieve_customer(
        secret_key=secret_key, customer_id=customer_id
    )
    current = _retrieve_authoritative_subscription(owned.stripe_subscription_id)
    if (
        customer.get("object") != "customer"
        or customer.get("id") != customer_id
        or customer.get("livemode") is not mode
        or customer.get("deleted") is True
        or current.get("object") != "subscription"
        or current.get("id") != owned.stripe_subscription_id
        or current.get("customer") != customer_id
        or current.get("livemode") is not mode
        or (current.get("metadata") or {}).get("tenant_id") not in {None, str(tenant_id)}
    ):
        raise forbidden("Unverified billing payment method ownership")
    method = (customer.get("invoice_settings") or {}).get("default_payment_method")
    if method is None or current.get("status") not in LIVE_SUBSCRIPTION_STATUSES:
        _mark_event(
            event,
            status="ignored",
            tenant_id=tenant_id,
            error_reason="No current billing payment change",
        )
        return {"status": "ignored"}
    if (
        not isinstance(method, dict)
        or method.get("object") != "payment_method"
        or not isinstance(method.get("id"), str)
        or not re.fullmatch(r"pm_[A-Za-z0-9]+", method["id"])
        or method.get("customer") != customer_id
        or method.get("livemode") is not mode
        or method.get("type") != "card"
    ):
        raise forbidden("Unverified customer default payment method")
    if current.get("default_payment_method") not in (None, ""):
        key = hashlib.sha256(
            f"{customer_id}:{owned.stripe_subscription_id}:{method['id']}".encode()
        ).hexdigest()
        updated = payment_method_client.clear_subscription_override(
            secret_key=secret_key,
            subscription_id=owned.stripe_subscription_id,
            idempotency_key=f"kova-portal-default-{key}",
        )
        if (
            updated.get("object") != "subscription"
            or updated.get("id") != owned.stripe_subscription_id
            or updated.get("customer") != customer_id
            or updated.get("livemode") is not mode
            or updated.get("default_payment_method") not in (None, "")
        ):
            raise StripeSubscriptionError(
                "Subscription did not adopt the verified customer default"
            )
        audit_service.log(
            db,
            action="billing.payment_method_updated",
            tenant_id=tenant_id,
            resource_type="subscription",
            resource_id=owned.id,
            changes={"source": "customer.updated", "inherits_customer_default": True},
        )
    _mark_event(event, status="processed", tenant_id=tenant_id)
    return {"status": "processed"}


def process_stripe_webhook(db: Session, *, payload: bytes, signature_header: str | None) -> dict:
    verify_stripe_signature(payload=payload, signature_header=signature_header)
    try:
        event_payload = json.loads(payload)
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise bad_request("Invalid Stripe webhook payload") from exc

    if not isinstance(event_payload, dict):
        raise bad_request("Invalid Stripe webhook payload")
    # Test and live signing secrets share the opaque `whsec_` prefix. The
    # verified Event's required boolean, not a guessed secret prefix, proves
    # its environment. Fail closed before persisting any event or subscription.
    if _requires_live_stripe() and event_payload.get("livemode") is not True:
        raise bad_request("Stripe test-mode events are not allowed in live production")

    stripe_event_id = event_payload.get("id")
    event_type = event_payload.get("type")
    if not stripe_event_id or not event_type:
        raise bad_request("Invalid Stripe webhook payload")

    event, _ = repository.claim_webhook_event(
        db,
        stripe_event_id=stripe_event_id,
        event_type=event_type,
        payload=(risk.project_event(event_payload)
                 if event_type in risk.RISK_EVENTS else event_payload),
    )
    if event.processing_status in {"processed", "ignored"} and not (
        event_type in risk.RISK_EVENTS and event.processing_status == "ignored"
        and risk.safe_review(event.payload) is None
    ):
        return {"status": event.processing_status}

    if event_type in risk.RISK_EVENTS:
        # Redelivered historical ignored rows may still contain the old raw payload.
        event.payload = risk.project_event(event_payload)
        # Evidence/triage never touches lifecycle or payment watermarks.
        try:
            result = risk.process(db, event, event_payload)
            db.commit()
            return result
        except Exception:
            _mark_event(event, status="failed", error_reason="Risk event processing failed")
            db.commit()
            raise

    stripe_object = event_payload.get("data", {}).get("object", {})
    tenant_id = _tenant_id_from_event_object(stripe_object)
    if tenant_id is None:
        # Production subscription-lifecycle events (customer.subscription.*)
        # carry no session metadata, and API 2026-04-22.dahlia moved the
        # invoice's subscription id into `parent.subscription_details`. Resolve
        # the tenant from the local subscription row keyed by the Stripe
        # subscription id so cancellations/updates still converge status.
        tenant_id = _tenant_id_from_related_subscription(
            db, event_type=event_type, stripe_object=stripe_object
        )

    try:
        if event_type == "customer.updated":
            # This path resolves ownership from the stored Customer mapping,
            # never from Customer metadata or its billing email.
            tenant_id = None
            result = _process_customer_default_payment(
                db, event=event, event_payload=event_payload, stripe_object=stripe_object,
            )
            db.commit()
            return result
        family = _event_family(event_type)
        tenant_id, initial_subscription = _initial_paid_invoice_subscription(
            db, event_type=event_type, event_payload=event_payload,
            stripe_object=stripe_object, tenant_id=tenant_id,
        )
        if family is not None and tenant_id is not None:
            after_commit: list[Callable[[], bool]] = []
            result = _process_temporal_event(
                db,
                event=event,
                event_payload=event_payload,
                stripe_object=stripe_object,
                tenant_id=tenant_id,
                after_commit=after_commit,
                initial_subscription=initial_subscription,
            )
            db.commit()
            for deliver_notice in after_commit:
                try:
                    deliver_notice()
                except Exception:
                    logger.error("billing.payment_failed_notice.error reason=delivery")
            return result
        if family is not None:
            reason = (
                "Missing subscription mapping"
                if family == EVENT_FAMILY_PAYMENT
                else "Missing tenant metadata"
            )
            logger.warning(
                "billing.webhook.ignored_unknown_tenant "
                "event_type=%s stripe_event_id=%s reason=%s",
                event_type,
                stripe_event_id,
                reason,
            )
            _mark_event(event, status="ignored", error_reason=reason)
        else:
            _mark_event(event, status="ignored", tenant_id=tenant_id)
        db.commit()
        return {"status": event.processing_status}
    except Exception as exc:
        _mark_event(event, status="failed", tenant_id=tenant_id, error_reason=str(exc))
        db.commit()
        raise


def reconcile_subscriptions(db: Session, *, limit: int = 100) -> dict[str, int]:
    """Bounded repair job that converges local subscription state to Stripe."""
    subscriptions = (
        db.query(Subscription)
        .filter(Subscription.stripe_subscription_id.is_not(None))
        .order_by(Subscription.updated_at.asc())
        .limit(limit)
        .all()
    )
    checked = updated = failed = 0
    for candidate in subscriptions:
        checked += 1
        tenant_id = candidate.tenant_id
        try:
            repository.lock_billing_tenant(db, tenant_id=tenant_id)
            locked = repository.lock_subscription_by_tenant(db, tenant_id=tenant_id)
            if locked is None or not locked.stripe_subscription_id:
                continue
            live = _retrieve_authoritative_subscription(locked.stripe_subscription_id)
            before = (
                locked.status,
                locked.current_period_end,
                locked.cancel_at_period_end,
                locked.canceled_at,
            )
            reconciled = _upsert_subscription_from_stripe_object(
                db, tenant_id=tenant_id, stripe_object=live
            )
            _set_watermark(
                reconciled,
                family=EVENT_FAMILY_LIFECYCLE,
                created_at=_now_utc(),
                event_id="internal-reconcile",
                event_type="customer.subscription.updated",
            )
            after = (
                reconciled.status,
                reconciled.current_period_end,
                reconciled.cancel_at_period_end,
                reconciled.canceled_at,
            )
            if before != after:
                updated += 1
                logger.warning(
                    "billing.reconciliation.divergence tenant_id=%s "
                    "previous_status=%s authoritative_status=%s",
                    tenant_id,
                    before[0],
                    after[0],
                )
            db.commit()
        except StripeSubscriptionError:
            failed += 1
            db.rollback()
            logger.exception("billing.reconciliation.lookup_failed tenant_id=%s", tenant_id)
    return {"checked": checked, "updated": updated, "failed": failed}
