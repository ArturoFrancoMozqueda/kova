"""Quick cashier switch with a personal PIN on a trusted counter device (ADR-048).

- An owner or manager enables a device with their password session. The device
  gets a random token in an HttpOnly cookie; only its SHA-256 is stored.
- Each member sets their own 4–6 digit PIN and a short name while signed in with
  their password. The PIN is never stored: bcrypt runs over an HMAC of the PIN,
  the member and the server secret, so a database copy alone cannot test PINs.
- On an enabled device a person picks their name and types their PIN. The server
  revokes the session that was open on that browser and opens one in their name
  marked ``auth_method='pin'`` that lasts at most 12 hours and cannot reach
  administration (``PASSWORD_ONLY`` permissions).
- Five wrong PINs lock that person's PIN for 15 minutes; every failure, lock and
  switch is audited. Revoking a device ends the sessions it opened.
"""

import hashlib
import hmac
import re
import secrets
from datetime import UTC, datetime, timedelta
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.audit import service as audit_service
from app.auth import service as auth_service
from app.auth.models import Membership, User, UserSession
from app.config import settings
from app.quick_switch.models import PosDevice, StaffPin
from app.shared.exceptions import bad_request, conflict, not_found, unauthorized

DEVICE_COOKIE = "kova_pos_device"
DEVICE_COOKIE_PATH = "/api/v1/auth"
DEVICE_TTL = timedelta(days=365)
PIN_SESSION_TTL = timedelta(hours=12)
PIN_FAILURE_LIMIT = 5
PIN_LOCK = timedelta(minutes=15)
_PIN = re.compile(r"^\d{4,6}$")
_WRONG_PIN = "El PIN no es correcto."


def _now() -> datetime:
    return datetime.now(UTC)


def _aware(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    return value if value.tzinfo else value.replace(tzinfo=UTC)


def password_required() -> HTTPException:
    return HTTPException(status_code=403, detail={
        "message": "Para esta sección entra con tu contraseña.",
        "reason": "password_required",
    })


def is_pin_session(session: UserSession | None) -> bool:
    return session is not None and session.auth_method == "pin"


# --- PINs ------------------------------------------------------------------------


def validate_pin(pin: str) -> None:
    if not _PIN.match(pin):
        raise bad_request("El PIN debe tener de 4 a 6 números")
    digits = [int(char) for char in pin]
    steps = {b - a for a, b in zip(digits, digits[1:], strict=False)}
    if len(set(digits)) == 1 or steps in ({1}, {-1}):
        raise bad_request("Elige un PIN menos obvio que números repetidos o seguidos")


def _peppered(membership_id: UUID, pin: str) -> str:
    return hmac.new(settings.secret_key.encode(), f"{membership_id}:{pin}".encode(),
                    hashlib.sha256).hexdigest()


def pin_status(db: Session, *, membership: Membership) -> dict:
    row = db.query(StaffPin).filter(
        StaffPin.tenant_id == membership.tenant_id, StaffPin.membership_id == membership.id
    ).first()
    return {"has_pin": row is not None, "display_name": row.display_name if row else None}


def set_pin(db: Session, *, user: User, membership: Membership, session: UserSession,
            pin: str, display_name: str) -> dict:
    if is_pin_session(session):
        raise password_required()
    validate_pin(pin)
    taken = db.query(StaffPin.id).filter(
        StaffPin.tenant_id == membership.tenant_id,
        func.lower(StaffPin.display_name) == display_name.lower(),
        StaffPin.membership_id != membership.id,
    ).first()
    if taken:
        raise conflict("Ya hay alguien con ese nombre en el cambio rápido; usa otro")
    row = db.query(StaffPin).filter(
        StaffPin.tenant_id == membership.tenant_id, StaffPin.membership_id == membership.id
    ).with_for_update().first()
    now = _now()
    hashed = auth_service.hash_password(_peppered(membership.id, pin))
    if row is None:
        row = StaffPin(tenant_id=membership.tenant_id, membership_id=membership.id,
                       user_id=user.id, display_name=display_name, pin_hash=hashed,
                       created_at=now, updated_at=now)
        db.add(row)
    else:
        row.display_name = display_name
        row.pin_hash = hashed
        row.failed_attempts = 0
        row.locked_until = None
        row.updated_at = now
    db.flush()
    audit_service.log(db, action="auth.pin_set", tenant_id=membership.tenant_id, user_id=user.id,
                      resource_type="membership", resource_id=membership.id,
                      changes={"display_name": display_name})
    db.commit()
    return pin_status(db, membership=membership)


def clear_pin(db: Session, *, tenant_id: UUID, actor_id: UUID, membership_id: UUID) -> None:
    row = db.query(StaffPin).filter(
        StaffPin.tenant_id == tenant_id, StaffPin.membership_id == membership_id
    ).first()
    if row is None:
        raise not_found("No hay un PIN para esta persona")
    db.delete(row)
    audit_service.log(db, action="auth.pin_cleared", tenant_id=tenant_id, user_id=actor_id,
                      resource_type="membership", resource_id=membership_id, changes={})
    db.commit()


def members_with_pin(db: Session, *, tenant_id: UUID) -> set[UUID]:
    return {membership_id for (membership_id,) in db.query(StaffPin.membership_id).filter(
        StaffPin.tenant_id == tenant_id)}


# --- devices -----------------------------------------------------------------------


def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def device_for_token(db: Session, token: str | None) -> PosDevice | None:
    """The enabled device behind a cookie; callers without tenant context use the identity DB."""
    if not token or len(token) > 200:
        return None
    device = db.query(PosDevice).filter(PosDevice.token_hash == _token_hash(token)).first()
    if device is None or device.revoked_at is not None:
        return None
    if _aware(device.created_at) + DEVICE_TTL <= _now():
        return None
    return device


def enable_device(db: Session, *, tenant_id: UUID, user_id: UUID, session: UserSession,
                  name: str, current_token: str | None) -> tuple[PosDevice, str]:
    if is_pin_session(session):
        raise password_required()
    previous = device_for_token(db, current_token)
    if previous is not None and previous.tenant_id == tenant_id:
        _revoke(db, previous, user_id)
    token = secrets.token_urlsafe(32)
    device = PosDevice(tenant_id=tenant_id, name=name, token_hash=_token_hash(token),
                       enabled_by_user_id=user_id, created_at=_now())
    db.add(device)
    db.flush()
    audit_service.log(db, action="auth.pos_device_enable", tenant_id=tenant_id, user_id=user_id,
                      resource_type="pos_device", resource_id=device.id, changes={"name": name})
    db.commit()
    return device, token


def list_devices(db: Session, *, tenant_id: UUID) -> list[PosDevice]:
    return (
        db.query(PosDevice)
        .filter(PosDevice.tenant_id == tenant_id, PosDevice.revoked_at.is_(None))
        .order_by(PosDevice.created_at.desc())
        .all()
    )


def _revoke(db: Session, device: PosDevice, user_id: UUID) -> None:
    now = _now()
    device.revoked_at = now
    device.revoked_by_user_id = user_id
    # Sessions this device opened end with it.
    db.query(UserSession).filter(
        UserSession.tenant_id == device.tenant_id, UserSession.pos_device_id == device.id,
        UserSession.revoked_at.is_(None),
    ).update({UserSession.revoked_at: now}, synchronize_session=False)
    audit_service.log(db, action="auth.pos_device_revoke", tenant_id=device.tenant_id,
                      user_id=user_id, resource_type="pos_device", resource_id=device.id,
                      changes={"name": device.name})


def revoke_device(db: Session, *, tenant_id: UUID, user_id: UUID, device_id: UUID) -> None:
    device = db.query(PosDevice).filter(
        PosDevice.tenant_id == tenant_id, PosDevice.id == device_id,
        PosDevice.revoked_at.is_(None),
    ).with_for_update().first()
    if device is None:
        raise not_found("No encontramos ese dispositivo")
    _revoke(db, device, user_id)
    db.commit()


def current_device(db: Session, *, tenant_id: UUID, token: str | None) -> dict | None:
    device = device_for_token(db, token)
    if device is None or device.tenant_id != tenant_id:
        return None
    return {"id": device.id, "name": device.name}


# --- switching -------------------------------------------------------------------------


def people(db: Session, *, device: PosDevice) -> dict:
    """Who can switch in on this device; identity DB, so every filter names the tenant."""
    from app.tenants.models import Tenant

    rows = (
        db.query(StaffPin, Membership.role)
        .join(Membership, (Membership.id == StaffPin.membership_id)
              & (Membership.tenant_id == device.tenant_id))
        .join(User, User.id == Membership.user_id)
        .filter(StaffPin.tenant_id == device.tenant_id, Membership.is_active.is_(True),
                User.is_active.is_(True))
        .order_by(func.lower(StaffPin.display_name))
        .all()
    )
    tenant = db.query(Tenant).filter(Tenant.id == device.tenant_id).first()
    now = _now()
    return {
        "tenant_name": tenant.name if tenant else "",
        "device_name": device.name,
        "people": [
            {"membership_id": pin.membership_id, "display_name": pin.display_name, "role": role,
             "locked": bool(pin.locked_until and _aware(pin.locked_until) > now)}
            for pin, role in rows
        ],
    }


def pin_login(db: Session, *, device: PosDevice, membership_id: UUID, pin: str,
              access_token: str | None, refresh_token: str | None, ip_address: str | None,
              user_agent: str | None) -> tuple[str, str]:
    """Open a PIN session for this member on this device; the identity DB runs it."""
    now = _now()
    row = db.query(StaffPin).filter(
        StaffPin.tenant_id == device.tenant_id, StaffPin.membership_id == membership_id
    ).with_for_update().first()
    membership = db.query(Membership).filter(
        Membership.id == membership_id, Membership.tenant_id == device.tenant_id,
        Membership.is_active.is_(True),
    ).first() if row else None
    user = db.query(User).filter(User.id == membership.user_id).first() if membership else None
    if row is None or membership is None or user is None or not user.is_active:
        # Same bcrypt cost as a real check, so timing does not reveal who has a PIN.
        auth_service.verify_password(pin, auth_service._DUMMY_PASSWORD_HASH)
        raise unauthorized(_WRONG_PIN)
    locked_until = _aware(row.locked_until)
    if locked_until and locked_until > now:
        db.rollback()
        raise HTTPException(
            status_code=429,
            detail="Este PIN se bloqueó por varios intentos; espera unos minutos o entra con tu "
                   "contraseña.",
            headers={"Retry-After": str(int((locked_until - now).total_seconds()) + 1)},
        )
    if not _PIN.match(pin) or not auth_service.verify_password(
        _peppered(membership.id, pin), row.pin_hash
    ):
        row.failed_attempts += 1
        locked = row.failed_attempts >= PIN_FAILURE_LIMIT
        if locked:
            row.failed_attempts = 0
            row.locked_until = now + PIN_LOCK
        audit_service.log(db, action="auth.pin_locked" if locked else "auth.pin_failed",
                          tenant_id=device.tenant_id, user_id=user.id,
                          resource_type="pos_device", resource_id=device.id,
                          ip_address=ip_address)
        db.commit()
        raise unauthorized(_WRONG_PIN)

    row.failed_attempts = 0
    row.locked_until = None
    # Whoever was signed in on this browser is signed out first.
    auth_service.logout_current_session(db, access_token=access_token,
                                        refresh_token=refresh_token, ip_address=ip_address)
    refresh_plain = auth_service._generate_token()
    session = UserSession(
        user_id=user.id, tenant_id=device.tenant_id,
        refresh_token_hash=auth_service._hash_token(refresh_plain),
        created_at=now, expires_at=now + PIN_SESSION_TTL, ip_address=ip_address,
        user_agent=(user_agent or "")[:500] or None, auth_method="pin", pos_device_id=device.id,
    )
    db.add(session)
    db.flush()
    device.last_used_at = now
    audit_service.log(db, action="auth.pin_login", tenant_id=device.tenant_id, user_id=user.id,
                      resource_type="pos_device", resource_id=device.id, ip_address=ip_address)
    access = auth_service.create_access_token(user.id, device.tenant_id, session.id)
    db.commit()
    return access, refresh_plain


def require_password_session(session: UserSession) -> None:
    if is_pin_session(session):
        raise password_required()


def assert_member(db: Session, *, tenant_id: UUID, membership_id: UUID) -> None:
    if db.query(Membership.id).filter(
        Membership.tenant_id == tenant_id, Membership.id == membership_id
    ).first() is None:
        raise not_found("No encontramos a esa persona")
