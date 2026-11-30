from uuid import UUID

from fastapi import APIRouter, Depends, Request, Response
from sqlalchemy.orm import Session

from app.auth.models import Membership, User, UserSession
from app.auth.router import _set_auth_cookies, request_client_ip
from app.billing.access import require_commercial_access
from app.config import settings
from app.db import get_db, get_privileged_db
from app.middleware.rate_limit import rate_limit
from app.quick_switch import service
from app.quick_switch.schemas import (
    DeviceEnable,
    DeviceResponse,
    PinLogin,
    PinSet,
    PinStatus,
    SwitchPeople,
)
from app.rbac.permissions import Permission
from app.shared.dependencies import get_current_session, require_permission
from app.shared.exceptions import unauthorized

router = APIRouter(tags=["quick-switch"])
Ctx = tuple[User, Membership, UserSession]
_NO_DEVICE = "Este dispositivo no tiene activado el cambio rápido de cajero."


def _set_device_cookie(response: Response, token: str) -> None:
    response.set_cookie(
        service.DEVICE_COOKIE, token, httponly=True, secure=settings.cookie_secure,
        samesite="strict", max_age=int(service.DEVICE_TTL.total_seconds()),
        path=service.DEVICE_COOKIE_PATH,
    )


def _device(request: Request, db: Session):
    device = service.device_for_token(db, request.cookies.get(service.DEVICE_COOKIE))
    if device is None:
        raise unauthorized(_NO_DEVICE)
    return device


# --- my PIN -------------------------------------------------------------------------


@router.get("/api/v1/auth/pin", response_model=PinStatus)
def my_pin(db: Session = Depends(get_db), ctx: Ctx = Depends(get_current_session)):
    return service.pin_status(db, membership=ctx[1])


@router.put("/api/v1/auth/pin", response_model=PinStatus)
def set_my_pin(body: PinSet, db: Session = Depends(get_db),
               ctx: Ctx = Depends(get_current_session)):
    user, membership, session = ctx
    return service.set_pin(db, user=user, membership=membership, session=session, pin=body.pin,
                           display_name=body.display_name)


@router.delete("/api/v1/auth/pin", status_code=204)
def clear_my_pin(db: Session = Depends(get_db), ctx: Ctx = Depends(get_current_session)):
    user, membership, session = ctx
    service.require_password_session(session)
    service.clear_pin(db, tenant_id=membership.tenant_id, actor_id=user.id,
                      membership_id=membership.id)


@router.delete("/api/v1/employees/{membership_id}/pin", status_code=204)
def clear_member_pin(membership_id: UUID, db: Session = Depends(get_db),
                     ctx: Ctx = Depends(require_permission(Permission.USERS_MANAGE))):
    user, membership, _ = ctx
    service.assert_member(db, tenant_id=membership.tenant_id, membership_id=membership_id)
    service.clear_pin(db, tenant_id=membership.tenant_id, actor_id=user.id,
                      membership_id=membership_id)


@router.get("/api/v1/employees/pins", response_model=list[UUID])
def members_with_pin(db: Session = Depends(get_db),
                     ctx: Ctx = Depends(require_permission(Permission.USERS_MANAGE))):
    return sorted(service.members_with_pin(db, tenant_id=ctx[1].tenant_id), key=str)


# --- devices ------------------------------------------------------------------------------


@router.post("/api/v1/auth/pin-devices", response_model=DeviceResponse, status_code=201)
def enable_device(
    body: DeviceEnable, request: Request, response: Response, db: Session = Depends(get_db),
    ctx: Ctx = Depends(require_commercial_access(Permission.SETTINGS_MANAGE)),
):
    user, membership, session = ctx
    device, token = service.enable_device(
        db, tenant_id=membership.tenant_id, user_id=user.id, session=session, name=body.name,
        current_token=request.cookies.get(service.DEVICE_COOKIE),
    )
    _set_device_cookie(response, token)
    return device


@router.get("/api/v1/auth/pin-devices", response_model=list[DeviceResponse])
def list_devices(db: Session = Depends(get_db),
                 ctx: Ctx = Depends(require_permission(Permission.SETTINGS_MANAGE))):
    return service.list_devices(db, tenant_id=ctx[1].tenant_id)


@router.post("/api/v1/auth/pin-devices/{device_id}/revoke", status_code=204)
def revoke_device(device_id: UUID, db: Session = Depends(get_db),
                  ctx: Ctx = Depends(require_permission(Permission.SETTINGS_MANAGE))):
    user, membership, _ = ctx
    service.revoke_device(db, tenant_id=membership.tenant_id, user_id=user.id,
                          device_id=device_id)


# --- switching ---------------------------------------------------------------------------------


@router.get("/api/v1/auth/pin/people", response_model=SwitchPeople,
            dependencies=[Depends(rate_limit(60, key="auth-pin-people", fail_closed=True))])
def switch_people(request: Request, db: Session = Depends(get_privileged_db)):
    # Before any session exists: the device cookie names the tenant, so the identity
    # DB runs it and every query filters by that tenant.
    return service.people(db, device=_device(request, db))


@router.post("/api/v1/auth/pin/login",
             dependencies=[Depends(rate_limit(30, key="auth-pin-login", fail_closed=True))])
def pin_login(body: PinLogin, request: Request, response: Response,
              db: Session = Depends(get_privileged_db)):
    device = _device(request, db)
    access, refresh = service.pin_login(
        db, device=device, membership_id=body.membership_id, pin=body.pin,
        access_token=request.cookies.get("access_token"),
        refresh_token=request.cookies.get("refresh_token"),
        ip_address=request_client_ip(request), user_agent=request.headers.get("user-agent"),
    )
    _set_auth_cookies(response, access, refresh)
    return {"message": "Logged in."}
