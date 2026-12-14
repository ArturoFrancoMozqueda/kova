import hashlib
import re
import secrets
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from uuid import UUID

import bcrypt
import jwt
from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.audit import service as audit_service
from app.audit.models import AuditLog
from app.auth import repository as repo
from app.auth.models import Membership, User, UserSession
from app.auth.schemas import MeResponse, UserResponse
from app.billing.offers import public_offer
from app.billing.plans import tiered_pricing_enabled
from app.config import settings
from app.email import service as email_service
from app.shared.exceptions import bad_request, conflict, forbidden, unauthorized
from app.shared.validation import validate_password_byte_length
from app.tenants import repository as tenant_repo
from app.tenants.feature_flags import resolve_feature_flags

# ── Passwords ─────────────────────────────────────────────────────────────────

_BCRYPT_ROUNDS = 12


def hash_password(password: str) -> str:
    try:
        validate_password_byte_length(password)
    except ValueError as exc:
        raise bad_request(str(exc)) from exc
    return bcrypt.hashpw(password.encode(), bcrypt.gensalt(rounds=_BCRYPT_ROUNDS)).decode()


def verify_password(plain: str, hashed: str) -> bool:
    encoded = plain.encode()
    if len(encoded) > 72:
        # Invalid input still pays the bcrypt cost for both known and unknown
        # accounts, preserving the generic login response and timing defense.
        bcrypt.checkpw(b"", hashed.encode())
        return False
    return bcrypt.checkpw(encoded, hashed.encode())


# A throwaway hash used to equalize login timing when the email is unknown. Verifying
# against it costs the same bcrypt work as a real account, so response time can't be
# used to tell whether an email is registered. This public, precomputed dummy
# is never an account credential. Avoid paying for a new bcrypt hash every cold
# start; verification still uses the same production cost as real passwords.
_DUMMY_PASSWORD_HASH = "$2b$12$Wo3iESN.7POwaT1RLu9gcuD6p.Z01WXMXwDiCM04tzWoqPNTM79Cm"


# ── Tokens ────────────────────────────────────────────────────────────────────

def _hash_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def _generate_token() -> str:
    return secrets.token_urlsafe(32)


def create_access_token(user_id: UUID, tenant_id: UUID, session_id: UUID) -> str:
    now = datetime.now(UTC)
    payload = {
        "sub": str(user_id),
        "tid": str(tenant_id),
        "jti": str(session_id),
        "iat": int(now.timestamp()),
        "exp": int((now + timedelta(seconds=settings.access_token_ttl_seconds)).timestamp()),
    }
    return jwt.encode(payload, settings.secret_key, algorithm="HS256")


def decode_access_token(token: str) -> dict:
    try:
        return jwt.decode(token, settings.secret_key, algorithms=["HS256"])
    except jwt.ExpiredSignatureError as exc:
        raise unauthorized("Tu sesión venció. Inicia sesión de nuevo.") from exc
    except jwt.InvalidTokenError as exc:
        raise unauthorized("Tu sesión no es válida. Inicia sesión de nuevo.") from exc


# ── Slug ──────────────────────────────────────────────────────────────────────

def _slugify(name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")
    return slug[:100] or "tenant"


def _unique_slug(db: Session, base: str) -> str:
    slug = base
    counter = 1
    while tenant_repo.get_by_slug(db, slug):
        slug = f"{base}-{counter}"
        counter += 1
    return slug


# ── Signup ────────────────────────────────────────────────────────────────────

class SignupOutcome:
    """Internal signup result; never expose its branch to a public client."""

    ACCOUNT_CREATED = "account_created"
    VERIFICATION_RESENT = "verification_resent"
    EMAIL_IN_USE = "email_in_use"

    def __init__(
        self,
        reason: str,
        *,
        user: User | None = None,
        tenant_id: UUID | None = None,
        verification_token_plain: str | None = None,
    ) -> None:
        self.reason = reason
        self.user = user
        self.tenant_id = tenant_id
        self.verification_token_plain = verification_token_plain


def signup(
    db: Session,
    *,
    email: str,
    password: str,
    tenant_name: str,
    accepted_terms: bool,
    billing_offer_revision: str | None = None,
    ip_address: str | None = None,
) -> SignupOutcome:
    """Create a tenant or recover an in-progress signup.

    `accepted_terms` is the user's explicit consent to the privacy notice and
    terms of service. It is required to create a brand new account; the
    timestamp and IP are persisted on `users` for LFPDPPP / GDPR evidence.
    Recovery branches (existing account) do not re-record consent.
    """
    if not accepted_terms:
        raise bad_request("Acepta los términos y el aviso de privacidad para crear tu cuenta.")
    # Decide the offer once for this request and preserve it through cohort creation.
    # Check before any account lookup so a stale form never reveals email existence
    # or sends a verification message while the customer is reviewing changed prices.
    tiered = tiered_pricing_enabled()
    if ((tiered or billing_offer_revision is not None)
            and billing_offer_revision != public_offer(tiered=tiered)["offer_revision"]):
        raise conflict(
            "Los planes de Kova cambiaron. Revisa los precios actualizados "
            "y vuelve a enviar tu registro."
        )
    # Every accepted attempt pays the same bcrypt cost, including duplicates.
    # Never replace an existing account's password with this candidate hash.
    hashed = hash_password(password)
    existing = repo.get_user_by_email(db, email)
    if existing is not None:
        membership = repo.get_membership_by_user(db, existing.id)
        tenant_id = membership.tenant_id if membership else None
        if existing.is_email_verified:
            audit_service.log(
                db,
                action="user.signup_blocked_existing",
                tenant_id=tenant_id,
                user_id=existing.id,
                resource_type="user",
                resource_id=existing.id,
                ip_address=ip_address,
            )
            db.commit()
            return SignupOutcome(SignupOutcome.EMAIL_IN_USE)

        # Unverified existing user — reissue verification token and resend.
        repo.invalidate_pending_tokens(
            db, user_id=existing.id, token_type="email_verification"
        )
        plain_token = _generate_token()
        repo.create_verification_token(
            db,
            user_id=existing.id,
            token_hash=_hash_token(plain_token),
            token_type="email_verification",
            expires_at=datetime.now(UTC) + timedelta(seconds=settings.token_ttl_seconds),
        )
        audit_service.log(
            db,
            action="user.signup_verification_resent",
            tenant_id=tenant_id,
            user_id=existing.id,
            resource_type="user",
            resource_id=existing.id,
            ip_address=ip_address,
        )
        db.commit()
        email_service.send_verification_email(to=existing.email, token=plain_token)
        return SignupOutcome(
            SignupOutcome.VERIFICATION_RESENT,
            verification_token_plain=plain_token,
        )

    user = repo.create_user(
        db,
        email=email,
        hashed_password=hashed,
        terms_accepted_at=datetime.now(UTC),
        terms_accepted_ip=ip_address,
    )

    slug = _unique_slug(db, _slugify(tenant_name))
    tenant = tenant_repo.create(db, name=tenant_name, slug=slug)
    tenant.billing_cohort = "tiered" if tiered else "standard"
    repo.create_membership(db, tenant_id=tenant.id, user_id=user.id, role="owner")

    plain_token = _generate_token()
    repo.create_verification_token(
        db,
        user_id=user.id,
        token_hash=_hash_token(plain_token),
        token_type="email_verification",
        expires_at=datetime.now(UTC) + timedelta(seconds=settings.token_ttl_seconds),
    )

    audit_service.log(
        db,
        action="user.signup",
        tenant_id=tenant.id,
        user_id=user.id,
        resource_type="user",
        resource_id=user.id,
        ip_address=ip_address,
    )

    db.commit()
    email_service.send_verification_email(to=user.email, token=plain_token)
    return SignupOutcome(
        SignupOutcome.ACCOUNT_CREATED,
        user=user,
        tenant_id=tenant.id,
        verification_token_plain=plain_token,
    )


# ── Verify email ──────────────────────────────────────────────────────────────

def verify_email(db: Session, *, token: str) -> None:
    vt = repo.get_verification_token(db, _hash_token(token), "email_verification")
    if not vt:
        raise bad_request("El enlace de verificación no es válido o ya venció. Pide uno nuevo.")
    repo.mark_token_used(db, vt)
    user = repo.get_user_by_id(db, vt.user_id)
    if user:
        repo.set_email_verified(db, user)
    db.commit()


def resend_verification_for_user(db: Session, *, user: User, ip_address: str | None = None) -> None:
    """Re-issue and re-send the verification email for a signed-in account.

    Needed because sign-in no longer requires verification: someone who never
    received the first email is now *inside* the product, and must be able to ask
    for another one without re-entering their password. Idempotent from the
    caller's perspective — already-verified accounts are a silent no-op so the
    endpoint cannot be used to probe verification state.
    """
    if user.is_email_verified:
        return
    repo.invalidate_pending_tokens(db, user_id=user.id, token_type="email_verification")
    plain_token = _generate_token()
    repo.create_verification_token(
        db,
        user_id=user.id,
        token_hash=_hash_token(plain_token),
        token_type="email_verification",
        expires_at=datetime.now(UTC) + timedelta(seconds=settings.token_ttl_seconds),
    )
    membership = repo.get_membership_by_user(db, user.id)
    audit_service.log(
        db,
        action="user.verification_resent_in_app",
        tenant_id=membership.tenant_id if membership else None,
        user_id=user.id,
        resource_type="user",
        resource_id=user.id,
        ip_address=ip_address,
    )
    db.commit()
    email_service.send_verification_email(to=user.email, token=plain_token)


# ── Login ─────────────────────────────────────────────────────────────────────

# Per-account brute-force lockout. Only attempts that did not end in a session
# count: a successful login (or a password reset, which proves inbox control)
# resets the streak, so an owner signing in all day is never throttled and the
# worst targeted lockout stays one short window. Kept identical to the previous
# per-account limiter (10 / 10 min) and to `docs/security/rate-limiting.md`.
LOGIN_FAILURE_LIMIT = 10
LOGIN_FAILURE_WINDOW_SECONDS = 600
_LOGIN_ATTEMPT_ACTION = "user.login_attempt"
_LOGIN_RESET_ACTIONS = ("user.login", "user.password_reset")


def _recent_failed_login_attempts(db: Session, user_id: UUID, now: datetime) -> list[datetime]:
    """Creation times of the attempts since the last success, newest first."""
    rows = db.execute(
        text(
            "SELECT action, created_at FROM audit_logs"
            " WHERE user_id = :user_id AND action = ANY(:actions) AND created_at >= :since"
            " ORDER BY created_at DESC, id DESC LIMIT :limit"
        ),
        {
            "user_id": user_id,
            "actions": [_LOGIN_ATTEMPT_ACTION, *_LOGIN_RESET_ACTIONS],
            "since": now - timedelta(seconds=LOGIN_FAILURE_WINDOW_SECONDS),
            "limit": LOGIN_FAILURE_LIMIT,
        },
    ).all()
    streak: list[datetime] = []
    for action, created_at in rows:
        if action != _LOGIN_ATTEMPT_ACTION:
            break
        streak.append(created_at)
    return streak


def _register_login_attempt(
    db: Session, *, user: User, tenant_id: UUID | None, ip_address: str | None
) -> None:
    """Refuse a locked account, otherwise record this attempt before bcrypt runs.

    The attempt is written (and committed) *before* the password is checked so
    a burst of parallel guesses cannot all slip under the limit while bcrypt is
    busy; a per-account advisory lock makes check-and-insert atomic without
    holding anything across the slow hash. The success path then writes
    ``user.login``, which closes the streak, so successes never count.
    """
    if settings.app_env == "local":
        return
    now = datetime.now(UTC)
    db.execute(
        text("SELECT pg_advisory_xact_lock(hashtextextended(:key, 0))"),
        {"key": f"kova-login-attempts:{user.id}"},
    )
    streak = _recent_failed_login_attempts(db, user.id, now)
    if len(streak) >= LOGIN_FAILURE_LIMIT:
        db.rollback()
        oldest = streak[-1].replace(tzinfo=UTC) if streak[-1].tzinfo is None else streak[-1]
        retry = oldest + timedelta(seconds=LOGIN_FAILURE_WINDOW_SECONDS) - now
        raise HTTPException(
            status_code=429,
            detail="Demasiadas peticiones. Intenta de nuevo en unos momentos.",
            headers={"Retry-After": str(max(1, int(retry.total_seconds()) + 1))},
        )
    db.add(
        AuditLog(
            tenant_id=tenant_id,
            user_id=user.id,
            action=_LOGIN_ATTEMPT_ACTION,
            resource_type="user",
            resource_id=user.id,
            ip_address=ip_address,
            created_at=now,
        )
    )
    db.commit()


def login(
    db: Session,
    *,
    email: str,
    password: str,
    ip_address: str | None = None,
    user_agent: str | None = None,
    unknown_account_throttle: Callable[[], None] | None = None,
) -> tuple[str, str, UserSession]:
    """Returns (access_token, refresh_token_plain, session).

    ``unknown_account_throttle`` bounds guesses against an address with no
    account. Every such attempt is a failure, so an attempt-counting limiter is
    exactly failure-only there, and locking unknown addresses the same way as
    real ones keeps the 429 from revealing which emails are registered.
    """
    user = repo.get_user_by_email(db, email)
    if not user:
        if unknown_account_throttle is not None:
            unknown_account_throttle()
        # Pay the same bcrypt cost as a real account so timing doesn't leak whether
        # the email exists, then fail with the same generic error.
        verify_password(password, _DUMMY_PASSWORD_HASH)
        raise unauthorized(
            "El correo o la contraseña no coinciden. Revisa tus datos e intenta de nuevo."
        )
    membership = repo.get_membership_by_user(db, user.id)
    _register_login_attempt(
        db,
        user=user,
        tenant_id=membership.tenant_id if membership else None,
        ip_address=ip_address,
    )
    if not verify_password(password, user.hashed_password):
        raise unauthorized(
            "El correo o la contraseña no coinciden. Revisa tus datos e intenta de nuevo."
        )
    # An unverified email no longer blocks the session. The password check above
    # already proves account control; holding a new owner at the door until an
    # inbox cooperates was costing a third of all signups (see
    # docs/audits/DIAGNOSTICO-CRECIMIENTO-2026-08-09.md) and every one of those
    # losses was invisible. Verification is still mandatory — it is enforced at
    # the paid boundary (`app.billing.router`) and surfaced as a persistent
    # in-app banner — so an unverified account can explore and sell, never pay.
    if not user.is_active:
        raise forbidden("Tu cuenta está desactivada. Pide al dueño del negocio que la reactive.")

    if not membership:
        raise forbidden("Tu cuenta ya no tiene acceso a ningún negocio. Pide acceso al dueño.")

    refresh_plain = _generate_token()
    now = datetime.now(UTC)
    session = repo.create_session(
        db,
        user_id=user.id,
        tenant_id=membership.tenant_id,
        refresh_token_hash=_hash_token(refresh_plain),
        expires_at=now + timedelta(seconds=settings.refresh_token_ttl_seconds),
        ip_address=ip_address,
        user_agent=user_agent,
    )

    access_token = create_access_token(user.id, membership.tenant_id, session.id)

    audit_service.log(
        db,
        action="user.login",
        tenant_id=membership.tenant_id,
        user_id=user.id,
        resource_type="user",
        resource_id=user.id,
        ip_address=ip_address,
    )

    db.commit()
    return access_token, refresh_plain, session


# ── Refresh ───────────────────────────────────────────────────────────────────

def refresh_session(db: Session, *, refresh_token: str) -> tuple[str, str]:
    """Returns (new_access_token, new_refresh_token_plain)."""
    session = repo.get_session_by_refresh_hash(db, _hash_token(refresh_token))
    now = datetime.now(UTC)

    if not session or session.revoked_at or session.expires_at.replace(tzinfo=UTC) < now:
        raise unauthorized("Tu sesión venció. Inicia sesión de nuevo.")

    # Absolute lifetime cap: rotation can't keep a session alive forever. Once a
    # session is older than the absolute TTL from creation, force a fresh login.
    absolute_deadline = session.created_at.replace(tzinfo=UTC) + timedelta(
        seconds=settings.refresh_token_absolute_ttl_seconds
    )
    if session.auth_method == "pin":
        # A PIN session lives one working day at most (ADR-048).
        from app.quick_switch.service import PIN_SESSION_TTL

        absolute_deadline = min(absolute_deadline,
                                session.created_at.replace(tzinfo=UTC) + PIN_SESSION_TTL)
    if now >= absolute_deadline:
        repo.revoke_session(db, session)
        db.commit()
        raise unauthorized("Tu sesión venció. Inicia sesión de nuevo.")

    new_refresh = _generate_token()
    # Never extend the sliding window past the absolute deadline.
    new_expires_at = min(
        now + timedelta(seconds=settings.refresh_token_ttl_seconds),
        absolute_deadline,
    )
    repo.rotate_refresh_token(
        db,
        session,
        new_hash=_hash_token(new_refresh),
        new_expires_at=new_expires_at,
    )
    new_access = create_access_token(session.user_id, session.tenant_id, session.id)
    db.commit()
    return new_access, new_refresh


# ── Logout ────────────────────────────────────────────────────────────────────

def logout_current_session(
    db: Session, *, access_token: str | None, refresh_token: str | None,
    ip_address: str | None = None,
) -> None:
    """Revoke only the session proven by browser cookies, including after access expiry.

    Like refresh, the opaque cookie lookup needs the identity connection before
    tenant context exists. Both lookups lock the row against concurrent rotation.
    No user, tenant or session identifier is accepted from the request body.
    Missing/already-revoked credentials are an idempotent local cookie cleanup.
    """
    session = (
        repo.get_session_by_refresh_hash(db, _hash_token(refresh_token))
        if refresh_token else None
    )
    if session is None and access_token:
        try:
            payload = decode_access_token(access_token)
            session_id = UUID(payload["jti"])
            user_id = UUID(payload["sub"])
            tenant_id = UUID(payload["tid"])
        except (HTTPException, KeyError, TypeError, ValueError):
            return
        session = repo.get_session_by_access_identity(
            db, session_id=session_id, user_id=user_id, tenant_id=tenant_id,
        )
    if session is not None and session.revoked_at is None:
        logout(db, session=session, ip_address=ip_address)


def logout(db: Session, *, session: UserSession, ip_address: str | None = None) -> None:
    audit_service.log(
        db,
        action="user.logout",
        tenant_id=session.tenant_id,
        user_id=session.user_id,
        resource_type="session",
        resource_id=session.id,
        ip_address=ip_address,
    )
    repo.revoke_session(db, session)
    db.commit()


def logout_all(
    db: Session, *, user_id: UUID, tenant_id: UUID, ip_address: str | None = None
) -> None:
    audit_service.log(
        db,
        action="user.logout_all",
        tenant_id=tenant_id,
        user_id=user_id,
        resource_type="user",
        resource_id=user_id,
        ip_address=ip_address,
    )
    repo.revoke_all_sessions(db, user_id)
    db.commit()


# ── Password reset ────────────────────────────────────────────────────────────

def request_password_reset(db: Session, *, email: str) -> str | None:
    """Returns plain token (dev only). Always succeeds to not leak email existence."""
    user = repo.get_user_by_email(db, email)
    if not user:
        return None
    # Invalidate any previously issued reset links so only the newest one works.
    repo.invalidate_pending_tokens(db, user_id=user.id, token_type="password_reset")
    plain = _generate_token()
    repo.create_verification_token(
        db,
        user_id=user.id,
        token_hash=_hash_token(plain),
        token_type="password_reset",
        expires_at=datetime.now(UTC) + timedelta(hours=1),
    )
    db.commit()
    if plain:
        email_service.send_password_reset_email(to=email, token=plain)
    return plain


def confirm_password_reset(db: Session, *, token: str, new_password: str) -> None:
    vt = repo.get_verification_token(db, _hash_token(token), "password_reset")
    if not vt:
        raise bad_request(
            "El enlace para cambiar tu contraseña no es válido o ya venció. Pide uno nuevo."
        )
    user = repo.get_user_by_id(db, vt.user_id)
    if not user:
        raise bad_request("El enlace para cambiar tu contraseña no es válido. Pide uno nuevo.")
    membership = repo.get_membership_by_user(db, user.id)
    repo.mark_token_used(db, vt)
    # Burn any other outstanding reset links for this user, not just the one used.
    repo.invalidate_pending_tokens(db, user_id=user.id, token_type="password_reset")
    repo.update_password(db, user, hash_password(new_password))
    repo.revoke_all_sessions(db, user.id)
    audit_service.log(
        db,
        action="user.password_reset",
        tenant_id=membership.tenant_id if membership else None,
        user_id=user.id,
        resource_type="user",
        resource_id=user.id,
    )
    db.commit()


# ── Me ────────────────────────────────────────────────────────────────────────

def get_me(db: Session, *, user: User, membership: Membership) -> MeResponse:
    tenant = tenant_repo.get_by_id(db, membership.tenant_id)
    return MeResponse(
        user=UserResponse(
            id=user.id,
            email=user.email,
            tenant_id=membership.tenant_id,
            role=membership.role,
            email_verified=user.is_email_verified,
        ),
        tenant_id=membership.tenant_id,
        tenant_name=tenant.name if tenant else "",
        feature_flags=resolve_feature_flags(tenant.feature_overrides if tenant else None),
    )
