from uuid import UUID

from fastapi import APIRouter, Depends, Header, Query, Response
from sqlalchemy.orm import Session

from app.auth.models import Membership, User, UserSession
from app.billing.access import require_commercial_access
from app.db import get_db
from app.dining import service
from app.dining.schemas import (
    FloorResponse,
    TabCancel,
    TabCheckout,
    TabCheckoutResponse,
    TabItemRemove,
    TabItemsAdd,
    TableCreate,
    TableResponse,
    TableUpdate,
    TabMove,
    TabOpen,
    TabResponse,
    Versioned,
)
from app.rbac.permissions import Permission

router = APIRouter(tags=["dining"])
Ctx = tuple[User, Membership, UserSession]
_OPERATE = require_commercial_access(Permission.ORDERS_CREATE)


@router.get("/api/v1/dining-tables", response_model=list[TableResponse])
def list_tables(
    include_inactive: bool = Query(default=False),
    db: Session = Depends(get_db),
    ctx: Ctx = Depends(_OPERATE),
):
    _, membership, _ = ctx
    return service.list_tables(db, tenant_id=membership.tenant_id,
                               include_inactive=include_inactive)


@router.post("/api/v1/dining-tables", response_model=TableResponse, status_code=201)
def create_table(
    body: TableCreate,
    db: Session = Depends(get_db),
    ctx: Ctx = Depends(require_commercial_access(Permission.CATALOG_UPDATE)),
):
    user, membership, _ = ctx
    return service.create_table(db, tenant_id=membership.tenant_id, user_id=user.id, body=body)


@router.patch("/api/v1/dining-tables/{table_id}", response_model=TableResponse)
def update_table(
    table_id: UUID,
    body: TableUpdate,
    db: Session = Depends(get_db),
    ctx: Ctx = Depends(require_commercial_access(Permission.CATALOG_UPDATE)),
):
    user, membership, _ = ctx
    return service.update_table(db, tenant_id=membership.tenant_id, user_id=user.id,
                                table_id=table_id, body=body)


@router.get("/api/v1/dining-floor", response_model=FloorResponse)
def floor(db: Session = Depends(get_db), ctx: Ctx = Depends(_OPERATE)):
    _, membership, _ = ctx
    return service.floor(db, tenant_id=membership.tenant_id)


@router.post("/api/v1/open-tabs", response_model=TabResponse)
def open_tab(body: TabOpen, db: Session = Depends(get_db), ctx: Ctx = Depends(_OPERATE)):
    user, membership, _ = ctx
    return service.open_tab(db, tenant_id=membership.tenant_id, user_id=user.id,
                            table_id=body.table_id)


@router.get("/api/v1/open-tabs/{tab_id}", response_model=TabResponse)
def get_tab(tab_id: UUID, db: Session = Depends(get_db), ctx: Ctx = Depends(_OPERATE)):
    _, membership, _ = ctx
    return service.get_tab(db, tenant_id=membership.tenant_id, tab_id=tab_id)


@router.post("/api/v1/open-tabs/{tab_id}/items", response_model=TabResponse, status_code=201)
def add_items(
    tab_id: UUID,
    body: TabItemsAdd,
    response: Response,
    key: str | None = Header(None, alias="Idempotency-Key"),
    db: Session = Depends(get_db),
    ctx: Ctx = Depends(_OPERATE),
):
    user, membership, _ = ctx
    status, result = service.add_items(db, tenant_id=membership.tenant_id, user_id=user.id,
                                       tab_id=tab_id, body=body, key=key)
    response.status_code = status
    return result


@router.post("/api/v1/open-tabs/{tab_id}/items/{item_id}/remove", response_model=TabResponse)
def remove_item(
    tab_id: UUID,
    item_id: UUID,
    body: TabItemRemove,
    db: Session = Depends(get_db),
    ctx: Ctx = Depends(_OPERATE),
):
    user, membership, _ = ctx
    return service.remove_item(db, tenant_id=membership.tenant_id, user_id=user.id,
                               role=membership.role, tab_id=tab_id, item_id=item_id, body=body)


@router.post("/api/v1/open-tabs/{tab_id}/send", response_model=TabResponse)
def send_round(tab_id: UUID, body: Versioned, db: Session = Depends(get_db),
               ctx: Ctx = Depends(_OPERATE)):
    user, membership, _ = ctx
    return service.send_round(db, tenant_id=membership.tenant_id, user_id=user.id,
                              tab_id=tab_id, version=body.version)


@router.post("/api/v1/open-tabs/{tab_id}/move", response_model=TabResponse)
def move_tab(tab_id: UUID, body: TabMove, db: Session = Depends(get_db),
             ctx: Ctx = Depends(_OPERATE)):
    user, membership, _ = ctx
    return service.move_tab(db, tenant_id=membership.tenant_id, user_id=user.id, tab_id=tab_id,
                            body=body)


@router.post("/api/v1/open-tabs/{tab_id}/cancel", response_model=TabResponse)
def cancel_tab(tab_id: UUID, body: TabCancel, db: Session = Depends(get_db),
               ctx: Ctx = Depends(_OPERATE)):
    user, membership, _ = ctx
    return service.cancel_tab(db, tenant_id=membership.tenant_id, user_id=user.id,
                              role=membership.role, tab_id=tab_id, body=body)


@router.post("/api/v1/open-tabs/{tab_id}/checkout", response_model=TabCheckoutResponse,
             status_code=201)
def checkout(
    tab_id: UUID,
    body: TabCheckout,
    response: Response,
    key: str | None = Header(None, alias="Idempotency-Key"),
    db: Session = Depends(get_db),
    ctx: Ctx = Depends(_OPERATE),
):
    user, membership, _ = ctx
    status, result = service.checkout(db, tenant_id=membership.tenant_id, user_id=user.id,
                                      tab_id=tab_id, body=body, key=key)
    response.status_code = status
    return result
