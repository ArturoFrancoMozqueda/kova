import hashlib

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from sqlalchemy.orm import Session

from app.auth import service
from app.auth.schemas import (
    LoginRequest,
    MeResponse,
    MessageResponse,
    PasswordResetConfirmBody,
    PasswordResetRequestBody,
    SessionProbeResponse,
    SignupRequest,
    SignupResponse,
    VerifyEmailRequest,
)
from app.config import settings
from app.db import get_db, get_privileged_db
from app.middleware.csrf import clear_csrf_cookie, set_csrf_cookie
from app.middleware.rate_limit import _get_client_ip, enforce_rate_limit, rate_limit
from app.shared.dependencies import get_current_session
from app.telemetry import service as telemetry_service

router = APIRouter(prefix="/api/v1/auth", tags=["auth"])


def _account_bucket(prefix: str, email: str) -> str:
    """Per-account rate-limit bucket keyed by a SHA-256 of the (already
    normalized) email, so raw addresses are never written into the rate-limiter
    store (e.g. Redis keys)."""
    digest = hashlib.sha256(email.encode()).hexdigest()
    return f"{prefix}:{digest}"


def request_client_ip(request: Request) -> str | None:
    """Real client IP for audit and consent records.

    ``request.client.host`` is the edge proxy in production. Reuse the rate
    limiter's resolution, which reads only the configured trusted header
    (``TRUSTED_CLIENT_IP_HEADER``, set by our own edge) and falls back to the
    socket peer; arbitrary forwarding headers are never trusted.
    """
    ip = _get_client_ip(request)
    if ip != "unknown":
        return ip
    # Nothing parsed as an IP (e.g. a unix-socket peer): keep the raw peer label
    # as before rather than dropping the record.
    return request.client.host[:45] if request.client and request.client.host else None


def _set_auth_cookies(response: Response, access_token: str, refresh_token: str) -> None:
    secure = settings.cookie_secure
    response.set_cookie(
        "access_token", access_token,
        httponly=True, secure=secure, samesite="lax",
        max_age=settings.access_token_ttl_seconds, path="/",
    )
    response.set_cookie(
        "refresh_token", refresh_token,
        httponly=True, secure=secure, samesite="lax",
        max_age=settings.refresh_token_ttl_seconds, path="/api/v1/auth",
    )
    set_csrf_cookie(response)


def _clear_auth_cookies(response: Response) -> None:
    response.delete_cookie("access_token", path="/")
    response.delete_cookie("refresh_token", path="/api/v1/auth")
    clear_csrf_cookie(response)


@router.post(
    "/signup", response_model=SignupResponse, status_code=201,
    dependencies=[Depends(rate_limit(10, key="auth-signup", fail_closed=True))],
    responses={409: {"description": "La oferta cambió. Revisa los planes antes de registrarte."}},
)
def signup(
    body: SignupRequest,
    request: Request,
    response: Response,
    # Pseudonymous, browser-generated id that stitches this signup back to the
    # visitor's landing view. Optional by design: a blocked localStorage costs us
    # the attribution join, never the account. Device/channel segmentation is
    # recovered by joining this id to the visitor's earlier landing events, so no
    # further context needs to cross the wire.
    x_kova_client_id: str | None = Header(default=None, alias="X-Kova-Client-Id"),
    # Pre-session: creates a brand-new tenant + its first membership/subscription
    # before any tenant context exists. Runs on the privileged engine (RLS bypass);
    # there is no cross-tenant read, only inserts for the tenant just created.
    db: Session = Depends(get_privileged_db),
):
    # Per-account throttle (in addition to the per-IP dependency) so signup spam
    # against one address can't slip through a botnet of rotating IPs.
    enforce_rate_limit(
        bucket_key=_account_bucket("auth-signup-acct", body.email),
        max_requests=5, window_seconds=3600, fail_closed=True,
    )
    outcome = service.signup(
        db,
        email=body.email,
        password=body.password,
        tenant_name=body.tenant_name,
        accepted_terms=body.accepted_terms,
        billing_offer_revision=body.billing_offer_revision,
        ip_address=request_client_ip(request),
    )
    if outcome.reason == service.SignupOutcome.ACCOUNT_CREATED:
        # Written here, not by the browser: the event is now true by
        # construction — no account, no event. See
        # docs/audits/DIAGNOSTICO-CRECIMIENTO-2026-08-09.md for why this moved.
        telemetry_service.record_signup_completed(db, client_id=x_kova_client_id)
    dev_token = (
        outcome.verification_token_plain
        if settings.app_env == "local"
        else None
    )
    # Public signup must not reveal account existence or verification state.
    # Local diagnostics retain the existing test/development conveniences only.
    return SignupResponse(
        message=(
            "Solicitud recibida. Puedes intentar iniciar sesión o revisar tu correo para continuar."
        ),
        reason="signup_received",
        user_id=outcome.user.id if settings.app_env == "local" and outcome.user else None,
        tenant_id=outcome.tenant_id if settings.app_env == "local" else None,
        dev_verification_token=dev_token,
    )


@router.post(
    "/verify", response_model=MessageResponse,
    dependencies=[Depends(rate_limit(20, key="auth-verify", fail_closed=True))],
)
def verify_email(body: VerifyEmailRequest, db: Session = Depends(get_privileged_db)):
    service.verify_email(db, token=body.token)
    return MessageResponse(message="Tu correo quedó verificado.")


@router.post(
    "/verify/resend",
    response_model=MessageResponse,
    dependencies=[Depends(rate_limit(5, window_seconds=3600, key="auth-verify-resend"))],
)
def resend_verification(
    request: Request,
    # Pre-verification account acting on itself; privileged engine matches the
    # rest of the identity flows, which are tenant-agnostic by construction.
    db: Session = Depends(get_privileged_db),
    ctx=Depends(get_current_session),
):
    """Re-send the verification email to the signed-in account's own address.

    The address is never taken from the request — only from the session — so this
    cannot be used to mail an arbitrary recipient.
    """
    user, _, _ = ctx
    service.resend_verification_for_user(
        db, user=user, ip_address=request_client_ip(request)
    )
    return MessageResponse(
        message="Te enviamos un correo de verificación. Revisa tu bandeja de entrada."
    )


@router.post("/login", dependencies=[Depends(rate_limit(20, key="auth-login", fail_closed=True))])
def login(
    body: LoginRequest,
    request: Request,
    response: Response,
    # Pre-session: resolves the user's tenant/membership across tenants and mints
    # a session before any tenant context exists. Privileged engine (RLS bypass).
    db: Session = Depends(get_privileged_db),
):
    # Per-account throttle bounds distributed password-spraying against a single
    # account that the per-IP limit alone would miss. It counts failures only:
    # for real accounts the service keeps a failure streak that a successful
    # login resets, so a third party can't burn an owner's budget by watching
    # them sign in. Unknown addresses use the attempt limiter below, where every
    # attempt is a failure anyway.
    def unknown_account_throttle() -> None:
        enforce_rate_limit(
            bucket_key=_account_bucket("auth-login-acct", body.email),
            max_requests=service.LOGIN_FAILURE_LIMIT,
            window_seconds=service.LOGIN_FAILURE_WINDOW_SECONDS,
            fail_closed=True,
        )

    access_token, refresh_token, _ = service.login(
        db,
        email=body.email,
        password=body.password,
        ip_address=request_client_ip(request),
        user_agent=request.headers.get("user-agent"),
        unknown_account_throttle=unknown_account_throttle,
    )
    _set_auth_cookies(response, access_token, refresh_token)
    return {"message": "Logged in."}


@router.post("/refresh")
def refresh(request: Request, response: Response, db: Session = Depends(get_privileged_db)):
    refresh_token = request.cookies.get("refresh_token")
    if not refresh_token:
        from app.shared.exceptions import unauthorized
        raise unauthorized("Tu sesión terminó. Inicia sesión de nuevo.")
    new_access, new_refresh = service.refresh_session(db, refresh_token=refresh_token)
    _set_auth_cookies(response, new_access, new_refresh)
    return {"message": "Token refreshed."}


@router.post("/logout", status_code=204)
def logout(
    request: Request,
    response: Response,
    # Like refresh, resolve the opaque cookie before tenant context exists.
    # The service revokes only that cookie's session; CSRF remains mandatory.
    db: Session = Depends(get_privileged_db),
):
    service.logout_current_session(
        db,
        access_token=request.cookies.get("access_token"),
        refresh_token=request.cookies.get("refresh_token"),
        ip_address=request_client_ip(request),
    )
    _clear_auth_cookies(response)


@router.post("/logout-all", status_code=204)
def logout_all(
    request: Request,
    response: Response,
    # Identity is still validated on the runtime connection below. Revocation
    # spans this user's memberships: runtime tenant RLS would otherwise leave
    # their sessions in other businesses alive. The service only targets the
    # authenticated user's id, never a client-supplied identity or tenant.
    db: Session = Depends(get_privileged_db),
    ctx=Depends(get_current_session),
):
    user, membership, _ = ctx
    service.logout_all(
        db,
        user_id=user.id,
        tenant_id=membership.tenant_id,
        ip_address=request_client_ip(request),
    )
    _clear_auth_cookies(response)


@router.post(
    "/password-reset/request", response_model=MessageResponse,
    dependencies=[Depends(rate_limit(5, key="auth-password-reset", fail_closed=True))],
)
def password_reset_request(
    body: PasswordResetRequestBody, db: Session = Depends(get_privileged_db)
):
    # Per-account throttle so reset-email spam can't be aimed at one victim from
    # many IPs (and keeps the anti-enumeration response cheap).
    enforce_rate_limit(
        bucket_key=_account_bucket("auth-reset-acct", body.email),
        max_requests=5, window_seconds=3600, fail_closed=True,
    )
    plain = service.request_password_reset(db, email=body.email)
    dev_token = plain if settings.app_env == "local" else None
    msg = "Si el correo está registrado, te enviamos un enlace para cambiar tu contraseña."
    return MessageResponse(message=msg, dev_reset_token=dev_token)


@router.post(
    "/password-reset/confirm", response_model=MessageResponse,
    dependencies=[Depends(rate_limit(10, key="auth-reset-confirm", fail_closed=True))],
)
def password_reset_confirm(
    body: PasswordResetConfirmBody, db: Session = Depends(get_privileged_db)
):
    service.confirm_password_reset(db, token=body.token, new_password=body.new_password)
    return MessageResponse(message="Tu contraseña se actualizó. Ya puedes iniciar sesión.")


@router.get("/me", response_model=MeResponse)
def me(db: Session = Depends(get_db), ctx=Depends(get_current_session)):
    user, membership, _ = ctx
    return service.get_me(db, user=user, membership=membership)


@router.get("/session", response_model=SessionProbeResponse)
def session_probe(
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
):
    try:
        user, membership, session = get_current_session(request, db)
    except HTTPException as exc:
        if exc.status_code in {401, 403}:
            return SessionProbeResponse(authenticated=False)
        raise

    # Lazily issue a CSRF token for authenticated sessions that don't have one
    # yet (e.g. users whose session predates the CSRF rollout).
    if not request.cookies.get("csrf_token"):
        set_csrf_cookie(response)

    me_response = service.get_me(db, user=user, membership=membership)
    from app.billing.access import get_billing_access_status
    from app.billing.plans import build_plan_snapshot
    from app.quick_switch import service as quick_switch

    commercial = get_billing_access_status(db, tenant_id=membership.tenant_id)
    return SessionProbeResponse(
        authenticated=True,
        user=me_response.user,
        tenant_id=me_response.tenant_id,
        tenant_name=me_response.tenant_name,
        feature_flags=me_response.feature_flags,
        commercial_access={
            "allowed": commercial.allowed,
            "reason": commercial.reason,
            "valid_until": commercial.valid_until,
            **build_plan_snapshot(db, tenant_id=membership.tenant_id),
        },
        auth_method="pin" if session.auth_method == "pin" else "password",
        quick_switch_device=quick_switch.current_device(
            db, tenant_id=membership.tenant_id,
            token=request.cookies.get(quick_switch.DEVICE_COOKIE),
        ),
    )
