"""Tables and open tabs (ADR-047).

- The business names its tables per branch; each table has at most one open tab.
- A tab collects items as they are ordered. Each item's price is frozen when it is
  added, like a pedido. Items are sent to the preparation queue in rounds: every
  station in a round gets a ticket that moves received → preparing → ready →
  delivered in the same queue as counter sales.
- Tracked stock in an open tab is held: counter sales cannot sell those pieces
  again until the tab is paid or cancelled.
- Charging the tab creates one sale from the tab's own lines (never from a client
  cart), with the split by person and the lots to sell. It is online-only and
  idempotent; a tab changed by another person since it was loaded is refused.
- Removing an item already sent, or cancelling a tab with items, needs the void
  permission (owner or manager) and is audited.
"""

import hashlib
from collections import defaultdict
from datetime import UTC, datetime
from decimal import Decimal
from typing import Any
from uuid import UUID

from sqlalchemy import func
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.audit import service as audit_service
from app.catalog.models import Product
from app.dining.models import DiningTable, OpenTab, OpenTabItem, TabPrepTicket
from app.dining.schemas import (
    TabCancel,
    TabCheckout,
    TabItemRemove,
    TabItemsAdd,
    TableCreate,
    TableUpdate,
    TabMove,
)
from app.idempotency import service as idempotency
from app.pricing import calculator
from app.rbac.permissions import Permission, has_permission
from app.shared.exceptions import bad_request, conflict, forbidden, not_found
from app.shared.timezone import tenant_timezone

MAX_TABLES = 200
MAX_TAB_ITEMS = 300
_OPEN_TICKET = ("received", "preparing", "ready")


def _now() -> datetime:
    return datetime.now(UTC)


def _unprocessable(code: str, message: str, **details) -> Exception:
    from fastapi import HTTPException

    return HTTPException(status_code=422, detail={"code": code, "message": message, **details})


# --- tables -------------------------------------------------------------------


def list_tables(db: Session, *, tenant_id: UUID, include_inactive: bool = False):
    query = db.query(DiningTable).filter(DiningTable.tenant_id == tenant_id)
    if not include_inactive:
        query = query.filter(DiningTable.is_active.is_(True))
    return query.order_by(DiningTable.position, func.lower(DiningTable.name)).all()


def _name_taken(db: Session, *, tenant_id: UUID, name: str, exclude: UUID | None = None) -> bool:
    query = db.query(DiningTable.id).filter(
        DiningTable.tenant_id == tenant_id,
        DiningTable.is_active.is_(True),
        func.lower(DiningTable.name) == name.lower(),
    )
    if exclude is not None:
        query = query.filter(DiningTable.id != exclude)
    return query.first() is not None


def create_table(db: Session, *, tenant_id: UUID, user_id: UUID, body: TableCreate):
    if _name_taken(db, tenant_id=tenant_id, name=body.name):
        raise conflict("Ya hay una mesa con ese nombre")
    count = db.query(func.count(DiningTable.id)).filter(
        DiningTable.tenant_id == tenant_id, DiningTable.is_active.is_(True)
    ).scalar()
    if count >= MAX_TABLES:
        raise bad_request(f"Solo puedes tener {MAX_TABLES} mesas activas por sucursal")
    position = db.query(func.coalesce(func.max(DiningTable.position) + 1, 0)).filter(
        DiningTable.tenant_id == tenant_id
    ).scalar()
    table = DiningTable(tenant_id=tenant_id, name=body.name, position=position)
    db.add(table)
    db.flush()
    audit_service.log(db, action="dining.table.create", tenant_id=tenant_id, user_id=user_id,
                      resource_type="dining_table", resource_id=table.id,
                      changes={"name": table.name})
    db.commit()
    return table


def update_table(db: Session, *, tenant_id: UUID, user_id: UUID, table_id: UUID,
                 body: TableUpdate):
    table = (
        db.query(DiningTable)
        .filter(DiningTable.tenant_id == tenant_id, DiningTable.id == table_id)
        .with_for_update()
        .first()
    )
    if table is None:
        raise not_found("No encontramos la mesa")
    changes = body.model_dump(exclude_none=True)
    reactivating = changes.get("is_active") is True and not table.is_active
    if "name" in changes or reactivating:
        name = changes.get("name", table.name)
        if _name_taken(db, tenant_id=tenant_id, name=name, exclude=table.id):
            raise conflict("Ya hay una mesa con ese nombre")
    if changes.get("is_active") is False and _open_tab_for_table(
        db, tenant_id=tenant_id, table_id=table.id
    ):
        raise conflict("La mesa tiene una cuenta abierta; cóbrala o cancélala antes de quitarla")
    for field, value in changes.items():
        setattr(table, field, value)
    table.updated_at = _now()
    db.flush()
    audit_service.log(db, action="dining.table.update", tenant_id=tenant_id, user_id=user_id,
                      resource_type="dining_table", resource_id=table.id,
                      changes={key: str(value) for key, value in changes.items()})
    db.commit()
    return table


def _active_table(db: Session, *, tenant_id: UUID, table_id: UUID) -> DiningTable:
    table = db.query(DiningTable).filter(
        DiningTable.tenant_id == tenant_id,
        DiningTable.id == table_id,
        DiningTable.is_active.is_(True),
    ).first()
    if table is None:
        raise not_found("No encontramos la mesa")
    return table


def _open_tab_for_table(db: Session, *, tenant_id: UUID, table_id: UUID) -> OpenTab | None:
    return db.query(OpenTab).filter(
        OpenTab.tenant_id == tenant_id, OpenTab.table_id == table_id, OpenTab.status == "open"
    ).first()


# --- reading tabs ---------------------------------------------------------------


def _modifier_body(snapshot: dict) -> dict:
    return {
        "modifier_group_name": snapshot["modifier_group_name"],
        "modifier_option_name": snapshot["modifier_option_name"],
        "price_delta_amount": Decimal(snapshot["price_delta_amount"]),
    }


def _item_body(item: OpenTabItem) -> dict:
    return {
        "id": item.id, "product_id": item.product_id, "product_name": item.product_name,
        "quantity": item.quantity, "unit_price_amount": item.unit_price_amount,
        "line_total_amount": item.line_total_amount,
        "modifiers": [_modifier_body(snapshot) for snapshot in item.modifiers],
        "note": item.note, "round_number": item.round_number, "added_at": item.added_at,
    }


def _active_items(db: Session, *, tenant_id: UUID, tab_ids: list[UUID]) -> dict[UUID, list]:
    grouped: dict[UUID, list[OpenTabItem]] = defaultdict(list)
    if not tab_ids:
        return grouped
    for item in (
        db.query(OpenTabItem)
        .filter(OpenTabItem.tenant_id == tenant_id, OpenTabItem.tab_id.in_(tab_ids),
                OpenTabItem.status == "active")
        .order_by(OpenTabItem.added_at, OpenTabItem.id)
    ):
        grouped[item.tab_id].append(item)
    return grouped


def _ticket_counts(db: Session, *, tenant_id: UUID, tab_ids: list[UUID]):
    counts: dict[UUID, dict[str, int]] = defaultdict(lambda: {"preparing": 0, "ready": 0})
    if not tab_ids:
        return counts
    rows = (
        db.query(TabPrepTicket.tab_id, TabPrepTicket.status, func.count(TabPrepTicket.id))
        .filter(TabPrepTicket.tenant_id == tenant_id, TabPrepTicket.tab_id.in_(tab_ids),
                TabPrepTicket.status.in_(_OPEN_TICKET))
        .group_by(TabPrepTicket.tab_id, TabPrepTicket.status)
    )
    for tab_id, status, count in rows:
        counts[tab_id]["ready" if status == "ready" else "preparing"] += count
    return counts


def _tab_bodies(db: Session, *, tenant_id: UUID, tabs: list[OpenTab]) -> dict[UUID, dict]:
    tab_ids = [tab.id for tab in tabs]
    items = _active_items(db, tenant_id=tenant_id, tab_ids=tab_ids)
    counts = _ticket_counts(db, tenant_id=tenant_id, tab_ids=tab_ids)
    names = dict(
        db.query(DiningTable.id, DiningTable.name)
        .filter(DiningTable.tenant_id == tenant_id,
                DiningTable.id.in_({tab.table_id for tab in tabs}))
        .all()
    ) if tabs else {}
    bodies = {}
    for tab in tabs:
        tab_items = items[tab.id]
        bodies[tab.id] = {
            "id": tab.id, "table_id": tab.table_id, "table_name": names.get(tab.table_id, ""),
            "status": tab.status, "version": tab.version, "opened_at": tab.opened_at,
            "closed_at": tab.closed_at, "sale_order_id": tab.sale_order_id,
            "items": [_item_body(item) for item in tab_items],
            "total_amount": calculator.order_total(
                [item.line_total_amount for item in tab_items]
            ),
            "unsent_count": sum(1 for item in tab_items if item.round_number is None),
            "preparing_count": counts[tab.id]["preparing"],
            "ready_count": counts[tab.id]["ready"],
        }
    return bodies


def tab_body(db: Session, *, tenant_id: UUID, tab: OpenTab) -> dict:
    return _tab_bodies(db, tenant_id=tenant_id, tabs=[tab])[tab.id]


def floor(db: Session, *, tenant_id: UUID) -> dict:
    tables = list_tables(db, tenant_id=tenant_id)
    tabs = db.query(OpenTab).filter(
        OpenTab.tenant_id == tenant_id, OpenTab.status == "open"
    ).all()
    bodies = _tab_bodies(db, tenant_id=tenant_id, tabs=tabs)
    by_table = {tab.table_id: bodies[tab.id] for tab in tabs}
    return {
        "tables": [
            {"id": table.id, "name": table.name, "position": table.position,
             "tab": by_table.get(table.id)}
            for table in tables
        ],
        "generated_at": _now(),
    }


def get_tab(db: Session, *, tenant_id: UUID, tab_id: UUID) -> dict:
    tab = db.query(OpenTab).filter(OpenTab.tenant_id == tenant_id, OpenTab.id == tab_id).first()
    if tab is None:
        raise not_found("No encontramos la cuenta")
    return tab_body(db, tenant_id=tenant_id, tab=tab)


def _open_tab_for_update(db: Session, *, tenant_id: UUID, tab_id: UUID, version: int) -> OpenTab:
    tab = (
        db.query(OpenTab)
        .filter(OpenTab.tenant_id == tenant_id, OpenTab.id == tab_id)
        .with_for_update()
        .first()
    )
    if tab is None:
        raise not_found("No encontramos la cuenta")
    if tab.status != "open":
        raise conflict("Esta cuenta ya se cerró")
    if tab.version != version:
        raise conflict("Esta cuenta cambió en otro dispositivo; revisa antes de continuar")
    return tab


def _touch(tab: OpenTab) -> None:
    tab.version += 1
    tab.updated_at = _now()


# --- held stock ----------------------------------------------------------------


def held_for_products(
    db: Session, *, tenant_id: UUID, product_ids: list[UUID], exclude_tab_id: UUID | None = None
) -> dict[UUID, int]:
    """Units of these products already served to tables that have not paid."""
    if not product_ids:
        return {}
    query = (
        db.query(OpenTabItem.product_id, func.sum(OpenTabItem.quantity))
        .join(OpenTab, (OpenTab.id == OpenTabItem.tab_id) & (OpenTab.tenant_id == tenant_id))
        .filter(OpenTabItem.tenant_id == tenant_id, OpenTabItem.product_id.in_(product_ids),
                OpenTabItem.status == "active", OpenTab.status == "open")
    )
    if exclude_tab_id is not None:
        query = query.filter(OpenTab.id != exclude_tab_id)
    return {product_id: int(total or 0)
            for product_id, total in query.group_by(OpenTabItem.product_id)}


def _check_stock(db: Session, *, tenant_id: UUID, wanted: dict[UUID, int],
                 exclude_tab_id: UUID | None) -> None:
    if not wanted:
        return
    from app.customer_orders import repository as customer_order_repo
    from app.inventory import repository as inventory_repo

    ids = sorted(wanted, key=lambda value: value.int)
    on_hand = inventory_repo.stock_on_hand_for_products(db, tenant_id=tenant_id, product_ids=ids)
    reserved = customer_order_repo.active_reserved_for_products(
        db, tenant_id=tenant_id, product_ids=ids
    )
    held = held_for_products(db, tenant_id=tenant_id, product_ids=ids,
                             exclude_tab_id=exclude_tab_id)
    for product_id in ids:
        available = max(0, on_hand.get(product_id, 0) - reserved.get(product_id, 0)
                        - held.get(product_id, 0))
        if wanted[product_id] > available:
            raise _unprocessable(
                "OUT_OF_STOCK", "No hay existencias suficientes para servir este producto.",
                product_id=str(product_id), available=available, requested=wanted[product_id],
            )


# --- changing tabs ---------------------------------------------------------------


def open_tab(db: Session, *, tenant_id: UUID, user_id: UUID, table_id: UUID) -> dict:
    table = _active_table(db, tenant_id=tenant_id, table_id=table_id)
    existing = _open_tab_for_table(db, tenant_id=tenant_id, table_id=table.id)
    if existing is not None:
        # Two people opening the same table land on the same tab.
        return tab_body(db, tenant_id=tenant_id, tab=existing)
    tab = OpenTab(tenant_id=tenant_id, table_id=table.id, opened_by_user_id=user_id,
                  opened_at=_now())
    db.add(tab)
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        existing = _open_tab_for_table(db, tenant_id=tenant_id, table_id=table_id)
        if existing is None:
            raise
        return tab_body(db, tenant_id=tenant_id, tab=existing)
    audit_service.log(db, action="dining.tab.open", tenant_id=tenant_id, user_id=user_id,
                      resource_type="open_tab", resource_id=tab.id,
                      changes={"table": table.name})
    body = tab_body(db, tenant_id=tenant_id, tab=tab)
    db.commit()
    return body


def _snapshot(snapshot: dict) -> dict:
    return {
        "modifier_group_id": str(snapshot["modifier_group_id"]),
        "modifier_group_name": snapshot["modifier_group_name"],
        "modifier_option_id": str(snapshot["modifier_option_id"]),
        "modifier_option_name": snapshot["modifier_option_name"],
        "price_delta_amount": str(calculator.money(snapshot["price_delta_amount"])),
    }


def _claim(db: Session, *, tenant_id: UUID, key: str | None, scope: str, body) -> tuple[str, Any]:
    if not key or len(key) > 200 or not key.strip():
        raise bad_request("Idempotency-Key debe contener de 1 a 200 caracteres")
    digest = hashlib.sha256(f"{scope}:{body.model_dump_json()}".encode()).hexdigest()
    return digest, idempotency.claim(db, tenant_id=tenant_id, key=key, request_hash=digest)


def add_items(db: Session, *, tenant_id: UUID, user_id: UUID, tab_id: UUID, body: TabItemsAdd,
              key: str | None) -> tuple[int, dict]:
    from app.modifiers import service as modifier_service
    from app.orders import repository as orders_repo

    try:
        digest, replay = _claim(db, tenant_id=tenant_id, key=key, scope=f"tab-items:{tab_id}",
                                body=body)
        if replay:
            return replay.response_status, replay.response_body
        tab = _open_tab_for_update(db, tenant_id=tenant_id, tab_id=tab_id, version=body.version)
        count = db.query(func.count(OpenTabItem.id)).filter(
            OpenTabItem.tenant_id == tenant_id, OpenTabItem.tab_id == tab.id,
            OpenTabItem.status == "active",
        ).scalar()
        if count + len(body.items) > MAX_TAB_ITEMS:
            raise bad_request("La cuenta llegó al máximo de productos; cóbrala y abre otra")
        ids = sorted({item.product_id for item in body.items}, key=lambda value: value.int)
        products = orders_repo.get_active_products_for_update(
            db, tenant_id=tenant_id, product_ids=ids
        )
        if len(products) != len(ids):
            raise not_found("Producto no encontrado")
        for product in products.values():
            if not product.is_sellable:
                raise _unprocessable("PRODUCT_NOT_SELLABLE",
                                     f"{product.name} es un insumo y no se vende.")
        wanted: dict[UUID, int] = defaultdict(int)
        for item in body.items:
            if products[item.product_id].track_inventory:
                wanted[item.product_id] += item.quantity
        # This tab's own pieces are held too: count them against the stock.
        _check_stock(db, tenant_id=tenant_id, wanted=dict(wanted), exclude_tab_id=None)
        priced = modifier_service.validate_and_price_modifiers_batch(
            db, tenant_id=tenant_id,
            lines=[(item.product_id, item.modifier_option_ids) for item in body.items],
        )
        now = _now()
        for item, (delta, snapshots) in zip(body.items, priced, strict=True):
            product = products[item.product_id]
            unit_price = calculator.money(product.price_amount + delta)
            db.add(OpenTabItem(
                tenant_id=tenant_id, tab_id=tab.id, product_id=product.id,
                product_name=product.name, quantity=item.quantity, unit_price_amount=unit_price,
                line_total_amount=calculator.line_total(unit_price, item.quantity),
                modifiers=[_snapshot(snapshot) for snapshot in snapshots], note=item.note,
                added_by_user_id=user_id, added_at=now,
            ))
        _touch(tab)
        db.flush()
        result = _json(tab_body(db, tenant_id=tenant_id, tab=tab))
        idempotency.store(db, tenant_id=tenant_id, key=key, request_hash=digest,
                          response_status=201, response_body=result)
        db.commit()
        return 201, result
    except Exception:
        db.rollback()
        raise


def _json(body: Any) -> Any:
    """Plain JSON for idempotent replays (UUIDs, Decimals and datetimes as strings)."""
    from fastapi.encoders import jsonable_encoder

    # Money stays an exact string, never a float.
    return jsonable_encoder(body, custom_encoder={Decimal: str})


def _send_round(db: Session, *, tenant_id: UUID, tab: OpenTab, items: list[OpenTabItem]) -> int:
    """Send every unsent item; stations in the round get a ticket. Returns sent count."""
    from app.prep_queue import service as prep_service
    from app.prep_queue.models import PrepStation

    unsent = [item for item in items if item.round_number is None]
    if not unsent:
        return 0
    last = db.query(func.coalesce(func.max(OpenTabItem.round_number), 0)).filter(
        OpenTabItem.tenant_id == tenant_id, OpenTabItem.tab_id == tab.id
    ).scalar()
    round_number = last + 1
    for item in unsent:
        item.round_number = round_number
    station_ids = {
        station_id
        for (station_id,) in db.query(Product.prep_station_id).filter(
            Product.tenant_id == tenant_id,
            Product.id.in_({item.product_id for item in unsent}),
            Product.prep_station_id.is_not(None),
        )
    }
    active = sorted(
        (station_id for (station_id,) in db.query(PrepStation.id).filter(
            PrepStation.tenant_id == tenant_id, PrepStation.id.in_(station_ids),
            PrepStation.is_active.is_(True),
        )),
        key=str,
    ) if station_ids else []
    if active:
        now = _now()
        local_date = now.astimezone(tenant_timezone(db, tenant_id=tenant_id)).date()
        number = prep_service._next_number(db, tenant_id=tenant_id, branch_id=tab.branch_id,
                                           local_date=local_date)
        for station_id in active:
            db.add(TabPrepTicket(
                tenant_id=tenant_id, branch_id=tab.branch_id, tab_id=tab.id,
                round_number=round_number, station_id=station_id, number=number,
                local_date=local_date, received_at=now,
            ))
    return len(unsent)


def send_round(db: Session, *, tenant_id: UUID, user_id: UUID, tab_id: UUID, version: int) -> dict:
    tab = _open_tab_for_update(db, tenant_id=tenant_id, tab_id=tab_id, version=version)
    items = _active_items(db, tenant_id=tenant_id, tab_ids=[tab.id])[tab.id]
    if not _send_round(db, tenant_id=tenant_id, tab=tab, items=items):
        raise bad_request("No hay productos nuevos por enviar a preparación")
    _touch(tab)
    db.flush()
    body = tab_body(db, tenant_id=tenant_id, tab=tab)
    db.commit()
    return body


def _cancel_tickets(db: Session, *, tenant_id: UUID, tab_id: UUID,
                    round_number: int | None = None, station_id: UUID | None = None) -> None:
    query = db.query(TabPrepTicket).filter(
        TabPrepTicket.tenant_id == tenant_id, TabPrepTicket.tab_id == tab_id,
        TabPrepTicket.status.in_(_OPEN_TICKET),
    )
    if round_number is not None:
        query = query.filter(TabPrepTicket.round_number == round_number)
    if station_id is not None:
        query = query.filter(TabPrepTicket.station_id == station_id)
    now = _now()
    for ticket in query:
        ticket.status = "cancelled"
        ticket.version += 1
        ticket.updated_at = now


def remove_item(db: Session, *, tenant_id: UUID, user_id: UUID, role: str, tab_id: UUID,
                item_id: UUID, body: TabItemRemove) -> dict:
    tab = _open_tab_for_update(db, tenant_id=tenant_id, tab_id=tab_id, version=body.version)
    item = db.query(OpenTabItem).filter(
        OpenTabItem.tenant_id == tenant_id, OpenTabItem.tab_id == tab.id,
        OpenTabItem.id == item_id, OpenTabItem.status == "active",
    ).with_for_update().first()
    if item is None:
        raise not_found("Producto no encontrado en la cuenta")
    sent = item.round_number is not None
    if sent:
        if not has_permission(role, Permission.ORDERS_VOID):
            raise forbidden("Quitar un producto ya enviado a preparación requiere a un gerente")
        if not body.reason:
            raise bad_request("Escribe por qué se quita el producto")
    now = _now()
    item.status = "removed"
    item.removed_at = now
    item.removed_by_user_id = user_id
    item.remove_reason = body.reason
    _touch(tab)
    db.flush()
    if sent:
        station_id = db.query(Product.prep_station_id).filter(
            Product.tenant_id == tenant_id, Product.id == item.product_id
        ).scalar()
        if station_id is not None:
            left = (
                db.query(func.count(OpenTabItem.id))
                .join(Product, (Product.id == OpenTabItem.product_id)
                      & (Product.tenant_id == tenant_id))
                .filter(OpenTabItem.tenant_id == tenant_id, OpenTabItem.tab_id == tab.id,
                        OpenTabItem.round_number == item.round_number,
                        OpenTabItem.status == "active", Product.prep_station_id == station_id)
                .scalar()
            )
            if not left:
                _cancel_tickets(db, tenant_id=tenant_id, tab_id=tab.id,
                                round_number=item.round_number, station_id=station_id)
        audit_service.log(db, action="dining.tab.remove_sent_item", tenant_id=tenant_id,
                          user_id=user_id, resource_type="open_tab", resource_id=tab.id,
                          changes={"product": item.product_name, "quantity": item.quantity,
                                   "amount": str(item.line_total_amount),
                                   "reason": body.reason})
    result = tab_body(db, tenant_id=tenant_id, tab=tab)
    db.commit()
    return result


def move_tab(db: Session, *, tenant_id: UUID, user_id: UUID, tab_id: UUID, body: TabMove) -> dict:
    tab = _open_tab_for_update(db, tenant_id=tenant_id, tab_id=tab_id, version=body.version)
    target = _active_table(db, tenant_id=tenant_id, table_id=body.table_id)
    if target.id == tab.table_id:
        raise bad_request("La cuenta ya está en esa mesa")
    if _open_tab_for_table(db, tenant_id=tenant_id, table_id=target.id):
        raise conflict("Esa mesa ya tiene una cuenta abierta")
    previous = tab.table_id
    tab.table_id = target.id
    _touch(tab)
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        raise conflict("Esa mesa ya tiene una cuenta abierta") from None
    audit_service.log(db, action="dining.tab.move", tenant_id=tenant_id, user_id=user_id,
                      resource_type="open_tab", resource_id=tab.id,
                      changes={"from": str(previous), "to": str(target.id)})
    result = tab_body(db, tenant_id=tenant_id, tab=tab)
    db.commit()
    return result


def cancel_tab(db: Session, *, tenant_id: UUID, user_id: UUID, role: str, tab_id: UUID,
               body: TabCancel) -> dict:
    tab = _open_tab_for_update(db, tenant_id=tenant_id, tab_id=tab_id, version=body.version)
    items = _active_items(db, tenant_id=tenant_id, tab_ids=[tab.id])[tab.id]
    if items:
        if not has_permission(role, Permission.ORDERS_VOID):
            raise forbidden("Cancelar una cuenta con productos requiere a un gerente")
        if not body.reason:
            raise bad_request("Escribe por qué se cancela la cuenta")
    now = _now()
    tab.status = "cancelled"
    tab.cancel_reason = body.reason or "Mesa sin consumo"
    tab.closed_at = now
    tab.closed_by_user_id = user_id
    _touch(tab)
    _cancel_tickets(db, tenant_id=tenant_id, tab_id=tab.id)
    db.flush()
    audit_service.log(db, action="dining.tab.cancel", tenant_id=tenant_id, user_id=user_id,
                      resource_type="open_tab", resource_id=tab.id,
                      changes={"reason": tab.cancel_reason, "items": len(items),
                               "amount": str(calculator.order_total(
                                   [item.line_total_amount for item in items]))})
    result = tab_body(db, tenant_id=tenant_id, tab=tab)
    db.commit()
    return result


# --- charging ------------------------------------------------------------------


def _groups_by_item(items: list[OpenTabItem], item_groups) -> dict[UUID, list[tuple[int, int]]]:
    """Split bill: each item's units by person; all units must be assigned."""
    if not item_groups:
        return {}
    by_item: dict[UUID, list[tuple[int, int]]] = {}
    for entry in item_groups:
        by_item.setdefault(entry.item_id, []).append((entry.split_group, entry.quantity))
    known = {item.id: item.quantity for item in items}
    if set(by_item) != set(known) or any(
        sum(quantity for _, quantity in parts) != known[item_id]
        or len({group for group, _ in parts}) != len(parts)
        for item_id, parts in by_item.items()
    ):
        raise _unprocessable("SPLIT_INCOMPLETE",
                             "Falta asignar cada unidad de la cuenta a una sola persona.")
    return {item_id: sorted(parts) for item_id, parts in by_item.items()}


def _portions(item: OpenTabItem, groups: dict[UUID, list[tuple[int, int]]]):
    """(person, units, amount) for an item; amounts add up to the line total exactly."""
    parts = groups.get(item.id)
    if not parts:
        return [(None, item.quantity, item.line_total_amount)]
    portions, taken = [], 0
    for split_group, quantity in parts:
        amount = calculator.money(
            item.line_total_amount * (taken + quantity) / item.quantity
        ) - calculator.money(item.line_total_amount * taken / item.quantity)
        portions.append((split_group, quantity, amount))
        taken += quantity
    return portions


def _sale_snapshots(item: OpenTabItem) -> list[dict]:
    return [
        {
            "modifier_group_id": UUID(snapshot["modifier_group_id"]),
            "modifier_group_name": snapshot["modifier_group_name"],
            "modifier_option_id": UUID(snapshot["modifier_option_id"]),
            "modifier_option_name": snapshot["modifier_option_name"],
            "price_delta_amount": Decimal(snapshot["price_delta_amount"]),
        }
        for snapshot in item.modifiers
    ]


def checkout(db: Session, *, tenant_id: UUID, user_id: UUID, tab_id: UUID, body: TabCheckout,
             key: str | None) -> tuple[int, dict]:
    """One sale from the tab's own lines; the tab closes in the same transaction."""
    from app.inventory import lots
    from app.orders import repository as orders_repo
    from app.orders import service as orders

    try:
        digest, replay = _claim(db, tenant_id=tenant_id, key=key, scope=f"tab-checkout:{tab_id}",
                                body=body)
        if replay:
            return replay.response_status, replay.response_body
        tab = _open_tab_for_update(db, tenant_id=tenant_id, tab_id=tab_id, version=body.version)
        items = _active_items(db, tenant_id=tenant_id, tab_ids=[tab.id])[tab.id]
        if not items:
            raise bad_request("La cuenta no tiene productos para cobrar")
        ids = sorted({item.product_id for item in items}, key=lambda value: value.int)
        products = orders_repo.get_active_products_for_update(
            db, tenant_id=tenant_id, product_ids=ids
        )
        if len(products) != len(ids):
            raise _unprocessable(
                "PRODUCT_UNAVAILABLE",
                "Hay un producto de la cuenta que ya no está en el catálogo; "
                "quítalo antes de cobrar.",
            )
        wanted: dict[UUID, int] = defaultdict(int)
        for item in items:
            if products[item.product_id].track_inventory:
                wanted[item.product_id] += item.quantity
        _check_stock(db, tenant_id=tenant_id, wanted=dict(wanted), exclude_tab_id=tab.id)
        if body.lot_allocations and set(body.lot_allocations) - set(wanted):
            raise bad_request("La selección de lotes contiene un producto que no está en la cuenta")
        pools = {}
        for product_id, quantity in wanted.items():
            product = products[product_id]
            if not product.track_lots:
                continue
            parts = (body.lot_allocations or {}).get(product_id) or lots.suggest(
                db, product, quantity
            )
            pools[product_id] = list(lots.choose(db, product, quantity, parts))
        groups = _groups_by_item(items, body.item_groups)
        lines = []
        for item in items:
            product = products[item.product_id]
            for split_group, quantity, amount in _portions(item, groups):
                lines.append(orders.PricedOrderLine(
                    product=product, product_name=item.product_name, quantity=quantity,
                    unit_price=item.unit_price_amount, line_total=amount,
                    modifier_snapshots=_sale_snapshots(item),
                    lot_allocations=(lots.split(pools[product.id], quantity)
                                     if product.track_lots else None),
                    split_group=split_group,
                ))
        sale = orders.persist_completed_order(
            db, tenant_id=tenant_id, user_id=user_id, priced_items=lines, payments=body.payments,
        )
        # Anything not sent yet goes to preparation with the payment.
        _send_round(db, tenant_id=tenant_id, tab=tab, items=items)
        now = _now()
        tab.status = "paid"
        tab.sale_order_id = sale.id
        tab.closed_at = now
        tab.closed_by_user_id = user_id
        _touch(tab)
        db.flush()
        result = _json({
            "tab": tab_body(db, tenant_id=tenant_id, tab=tab),
            "sale_order": orders.serialize_order(db, tenant_id=tenant_id, order=sale),
        })
        audit_service.log(db, action="orders.create", tenant_id=tenant_id, user_id=user_id,
                          resource_type="order", resource_id=sale.id,
                          changes={"source": "open_tab", "open_tab_id": str(tab.id)})
        audit_service.log(db, action="dining.tab.checkout", tenant_id=tenant_id,
                          user_id=user_id, resource_type="open_tab", resource_id=tab.id,
                          changes={"sale_order_id": str(sale.id),
                                   "total": str(sale.total_amount)})
        idempotency.store(db, tenant_id=tenant_id, key=key, request_hash=digest,
                          response_status=201, response_body=result)
        db.commit()
        return 201, result
    except Exception:
        db.rollback()
        raise


def cancel_for_sale(db: Session, *, tenant_id: UUID, order_id: UUID) -> None:
    """A voided tab sale leaves the preparation queue too."""
    tab_id = db.query(OpenTab.id).filter(
        OpenTab.tenant_id == tenant_id, OpenTab.sale_order_id == order_id
    ).scalar()
    if tab_id is not None:
        _cancel_tickets(db, tenant_id=tenant_id, tab_id=tab_id)


# --- the preparation queue -----------------------------------------------------------


def queue_cards(db: Session, *, tenant_id: UUID, now: datetime, recent_delivered) -> list[dict]:
    """Tab rounds as preparation cards, in the same shape as a counter ticket."""
    from sqlalchemy import or_

    tickets = (
        db.query(TabPrepTicket)
        .filter(
            TabPrepTicket.tenant_id == tenant_id,
            or_(TabPrepTicket.status.in_(_OPEN_TICKET),
                (TabPrepTicket.status == "delivered")
                & (TabPrepTicket.delivered_at >= now - recent_delivered)),
        )
        .order_by(TabPrepTicket.received_at, TabPrepTicket.number)
        .limit(300)
        .all()
    )
    if not tickets:
        return []
    tab_ids = list({ticket.tab_id for ticket in tickets})
    names = dict(
        db.query(OpenTab.id, DiningTable.name)
        .join(DiningTable, (DiningTable.id == OpenTab.table_id)
              & (DiningTable.tenant_id == tenant_id))
        .filter(OpenTab.tenant_id == tenant_id, OpenTab.id.in_(tab_ids))
        .all()
    )
    rows = (
        db.query(OpenTabItem, Product.prep_station_id)
        .join(Product, (Product.id == OpenTabItem.product_id) & (Product.tenant_id == tenant_id))
        .filter(OpenTabItem.tenant_id == tenant_id, OpenTabItem.tab_id.in_(tab_ids),
                OpenTabItem.status == "active", OpenTabItem.round_number.is_not(None),
                Product.prep_station_id.is_not(None))
        .order_by(OpenTabItem.added_at, OpenTabItem.id)
        .all()
    )
    grouped: dict[tuple[UUID, int, UUID], list[dict]] = defaultdict(list)
    for item, station_id in rows:
        grouped[(item.tab_id, item.round_number, station_id)].append({
            "product_name": item.product_name, "quantity": item.quantity,
            "modifiers": [snapshot["modifier_option_name"] for snapshot in item.modifiers],
            "note": item.note,
        })
    return [
        {
            "kind": "tab", "id": ticket.id, "station_id": ticket.station_id,
            "status": ticket.status, "version": ticket.version, "number": ticket.number,
            "table_name": names.get(ticket.tab_id), "round_number": ticket.round_number,
            "received_at": ticket.received_at, "preparing_at": ticket.preparing_at,
            "ready_at": ticket.ready_at, "delivered_at": ticket.delivered_at,
            "items": grouped[(ticket.tab_id, ticket.round_number, ticket.station_id)],
        }
        for ticket in tickets
    ]
