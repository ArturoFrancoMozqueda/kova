import hashlib
import json
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import Any
from uuid import UUID, uuid4

from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.audit import service as audit_service
from app.business_settings import repository as business_settings_repo
from app.catalog.models import Product
from app.fiscal import repository as fiscal_repo
from app.idempotency import service as idempotency_service
from app.inventory import lots
from app.inventory import repository as inventory_repo
from app.inventory.lot_schemas import LotAllocation
from app.inventory.service import _validate_movement_range
from app.loyalty import service as loyalty_service
from app.modifiers import service as modifier_service
from app.modifiers.models import OrderItemModifier
from app.orders import repository as repo
from app.orders.models import Order, OrderItem, Payment
from app.orders.schemas import OrderCreate, PaymentCreate, RefundCreate
from app.prep_queue import service as prep_service
from app.pricing import calculator
from app.rbac.permissions import Permission, has_permission
from app.recipes import service as recipes_service
from app.shared.exceptions import bad_request, conflict, forbidden, not_found
from app.shifts import repository as shifts_repo
from app.tenants import repository as tenant_repo

# Bound the client-supplied ring-time so a skewed or malicious clock cannot
# rewrite history: a value more than a day in the future or a month in the past
# is treated as untrustworthy and falls back to server-now.
_MAX_FUTURE_SKEW = timedelta(hours=24)
_MAX_PAST_SKEW = timedelta(days=30)


def _clamp_occurred_at(occurred_at: datetime | None) -> datetime:
    """Resolve the sale's ring-time to a trusted, tz-aware UTC datetime.

    None (online sales / legacy queue items) → server now. A client value is
    normalized to UTC and accepted only within the skew window; anything
    outside it degrades to server now rather than corrupting reports.
    """
    now = datetime.now(UTC)
    if occurred_at is None:
        return now
    ts = occurred_at
    ts = ts.replace(tzinfo=UTC) if ts.tzinfo is None else ts.astimezone(UTC)
    if ts > now + _MAX_FUTURE_SKEW or ts < now - _MAX_PAST_SKEW:
        return now
    return ts


def _hash_payload(payload: dict[str, Any]) -> str:
    encoded = json.dumps(payload, sort_keys=True, default=str, separators=(",", ":"))
    return hashlib.sha256(encoded.encode()).hexdigest()


def _stored_response(
    db: Session, *, tenant_id: UUID, idempotency_key: str, payload: dict[str, Any]
) -> tuple[int, dict[str, Any]] | None:
    existing = idempotency_service.claim(
        db,
        tenant_id=tenant_id,
        key=idempotency_key,
        request_hash=_hash_payload(payload),
    )
    if not existing:
        return None
    return existing.response_status or 200, existing.response_body or {}


def _store_response(
    db: Session,
    *,
    tenant_id: UUID,
    idempotency_key: str,
    payload: dict[str, Any],
    status_code: int,
    response_body: dict[str, Any],
) -> None:
    idempotency_service.store(
        db,
        tenant_id=tenant_id,
        key=idempotency_key,
        request_hash=_hash_payload(payload),
        response_status=status_code,
        response_body=response_body,
    )


def _payment_body(payment: Payment) -> dict[str, Any]:
    return {
        "id": str(payment.id),
        "method": payment.method,
        "amount_amount": str(payment.amount_amount),
        "amount_tendered_amount": (
            str(payment.amount_tendered_amount)
            if payment.amount_tendered_amount is not None
            else None
        ),
        "change_due_amount": str(payment.change_due_amount),
        "reference": payment.reference,
        # Same shape in create, read and receipt responses (see PaymentResponse).
        "deposit_applied": bool(payment.deposit_applied),
        "split_group": payment.split_group,
    }


def _modifier_bodies(mods: list[OrderItemModifier]) -> list[dict]:
    return [
        {
            "modifier_group_name": m.modifier_group_name,
            "modifier_option_name": m.modifier_option_name,
            "price_delta_amount": str(m.price_delta_amount),
        }
        for m in mods
    ]


def _order_body(db: Session, *, tenant_id: UUID, order: Order) -> dict[str, Any]:
    from app.coupons.service import order_coupon
    from app.loyalty.rewards import order_reward

    items = repo.list_order_items(db, tenant_id=tenant_id, order_id=order.id)
    payments = repo.list_payments(db, tenant_id=tenant_id, order_id=order.id)
    modifiers = repo.order_item_modifiers_for_items(
        db, tenant_id=tenant_id, item_ids=[item.id for item in items]
    )
    body = _order_body_from_rows(
        db,
        tenant_id=tenant_id,
        order=order,
        items=items,
        payments=payments,
        modifiers=modifiers,
        loyalty_reward=order_reward(db, tenant_id, order.id),
    )
    body["coupon"] = order_coupon(db, tenant_id=tenant_id, order_id=order.id)
    # Whether checkout took the line out of stock; the refund form only offers
    # restocking for lines that actually consumed inventory.
    consumed = repo.stock_consuming_item_ids(db, tenant_id=tenant_id, order_id=order.id)
    for item in body["items"]:
        item["stock_consumed"] = UUID(item["id"]) in consumed
    return body


def _order_body_from_rows(
    db: Session,
    *,
    tenant_id: UUID,
    order: Order,
    items: list[OrderItem],
    payments: list[Payment],
    modifiers: dict[UUID, list[OrderItemModifier]],
    loyalty_reward: dict[str, Any] | None,
) -> dict[str, Any]:
    """Serialize rows already in hand; ordering matches the repository reads (by id)."""
    items = sorted(items, key=lambda item: item.id.int)
    payments = sorted(payments, key=lambda payment: payment.id.int)
    return {
        "loyalty_reward": loyalty_reward,
        "id": str(order.id),
        "tenant_id": str(order.tenant_id),
        "branch_id": str(order.branch_id),
        "status": order.status,
        "customer_id": str(order.customer_id) if order.customer_id else None,
        "discount_amount": str(order.discount_amount),
        "tax_rate": str(order.tax_rate),
        "tax_amount": str(order.tax_amount),
        "subtotal_amount": str(order.subtotal_amount),
        "total_amount": str(order.total_amount),
        "items": [
            {
                "id": str(item.id),
                "product_id": str(item.product_id),
                "product_name": item.product_name,
                "quantity": item.quantity,
                "lot_tracked": item.lot_tracked,
                "lot_allocations": lots.sale_history_parts(db, tenant_id, item.id)
                if item.lot_tracked
                else [],
                "unit_price_amount": str(item.unit_price_amount),
                "line_total_amount": str(item.line_total_amount),
                "modifiers": _modifier_bodies(
                    sorted(modifiers.get(item.id, []), key=lambda mod: mod.id.int)
                ),
                "split_group": item.split_group,
            }
            for item in items
        ],
        "payments": [_payment_body(p) for p in payments],
    }


def serialize_order(db: Session, *, tenant_id: UUID, order: Order) -> dict[str, Any]:
    """Serialize a financial sale for another backend workflow."""
    return _order_body(db, tenant_id=tenant_id, order=order)


@dataclass(frozen=True)
class PricedOrderLine:
    product: Product
    product_name: str
    quantity: int
    unit_price: Decimal
    line_total: Decimal
    modifier_snapshots: list[dict[str, Any]]
    lot_allocations: list[LotAllocation] | None = None
    split_group: int | None = None


def validate_split_groups(
    item_groups: list[int | None],
    line_totals: list[Decimal],
    payments: list[PaymentCreate],
    credit: Decimal = Decimal("0.00"),
) -> None:
    """A split bill ("each pays their own") must cover each person exactly.

    Every line and every payment names a person, or none does. Each person's
    payments equal the sum of their lines minus their share of any credit
    already collected (a customer order deposit), shared by line totals.
    """
    payment_groups = [payment.split_group for payment in payments]
    if all(group is None for group in item_groups + payment_groups):
        return
    if any(group is None for group in item_groups + payment_groups):
        raise bad_request("Asigna cada artículo y cada pago a una persona")
    owed: dict[int, Decimal] = {}
    for group, total in zip(item_groups, line_totals, strict=True):
        owed[group] = owed.get(group, Decimal("0.00")) + total
    people = sorted(owed)
    shares = calculator.allocate_amount([owed[person] for person in people], credit)
    due = {person: calculator.money(owed[person] - share) for person, share in zip(
        people, shares, strict=True)}
    paid: dict[int, Decimal] = {}
    for payment in payments:
        paid[payment.split_group] = paid.get(payment.split_group, Decimal("0.00")) + payment.amount
    if set(paid) - set(owed):
        raise bad_request("Hay un pago de una persona sin artículos")
    for person in people:
        if calculator.money(paid.get(person, Decimal("0.00"))) != due[person]:
            raise bad_request(f"La persona {person} debe pagar ${due[person]}")


def _validate_payments(
    payments: list[PaymentCreate], total: Decimal, already_paid: Decimal = Decimal("0.00")
) -> list[tuple[Decimal, Decimal | None, Decimal]]:
    """Validate split payment entries and return (amount, tendered, change_due) per entry."""
    payment_sum = calculator.money(sum(p.amount for p in payments) + already_paid)
    if payment_sum != total:
        raise bad_request(
            f"Los pagos suman ${payment_sum} y el total de la venta es ${total}. "
            "Ajusta los montos para que coincidan."
        )

    result = []
    for p in payments:
        amount = calculator.money(p.amount)
        if p.method == "cash":
            if p.amount_tendered is None:
                raise bad_request("Indica cuánto efectivo recibiste para cobrar en efectivo.")
            tendered = calculator.money(p.amount_tendered)
            if tendered < amount:
                raise bad_request(
                    "El efectivo recibido no alcanza para el pago en efectivo. Revisa el monto "
                    "recibido."
                )
            result.append((amount, tendered, calculator.money(tendered - amount)))
        else:
            result.append((amount, None, Decimal("0.00")))
    return result


def persist_completed_order(
    db: Session,
    *,
    tenant_id: UUID,
    user_id: UUID,
    priced_items: list[PricedOrderLine],
    payments: list[PaymentCreate],
    client_uuid: UUID | None = None,
    link_to_open_shift: bool = True,
    shift_id: UUID | None = None,
    occurred_at: datetime | None = None,
    customer_id: UUID | None = None,
    applied_deposits: list[tuple[str, Decimal]] | None = None,
) -> Order:
    """Persist one trusted, fully paid sale without audit, idempotency or commit.

    applied_deposits are (method, amount) collected earlier as customer order
    deposits; they count toward the total but are not cash taken now.
    """
    total = calculator.order_total([line.line_total for line in priced_items])
    applied_deposits = applied_deposits or []
    already_paid = calculator.money(sum(amount for _, amount in applied_deposits))
    validated_payments = _validate_payments(payments, total, already_paid)
    validate_split_groups(
        [line.split_group for line in priced_items],
        [line.line_total for line in priced_items],
        payments,
        already_paid,
    )
    if customer_id is not None:
        from app.customers.models import Customer

        customer = db.query(Customer).filter(
            Customer.tenant_id == tenant_id, Customer.id == customer_id,
            Customer.is_active.is_(True),
        ).first()
        if customer is None:
            raise not_found("Cliente activo no encontrado")

    if link_to_open_shift:
        has_cash_payment = any(payment.method == "cash" for payment in payments)
        open_shift = (
            shifts_repo.get_open_shift_for_update(db, tenant_id=tenant_id)
            if has_cash_payment
            else shifts_repo.get_open_shift(db, tenant_id=tenant_id)
        )
        if has_cash_payment and not open_shift:
            raise bad_request("Para cobrar en efectivo, abre un turno de caja primero.")
        shift_id = open_shift.id if open_shift else None

    order = repo.create_order(
        db,
        tenant_id=tenant_id,
        user_id=user_id,
        subtotal_amount=total,
        total_amount=total,
        client_uuid=client_uuid,
        shift_id=shift_id,
        occurred_at=_clamp_occurred_at(occurred_at),
        customer_id=customer_id,
    )
    consumed: list[tuple[OrderItem, Product, list[UUID]]] = []
    for line in priced_items:
        order_item = repo.create_order_item(
            db,
            tenant_id=tenant_id,
            order_id=order.id,
            product=line.product,
            product_name=line.product_name,
            quantity=line.quantity,
            unit_price_amount=line.unit_price,
            line_total_amount=line.line_total,
            split_group=line.split_group,
        )
        for snapshot in line.modifier_snapshots:
            db.add(
                OrderItemModifier(
                    tenant_id=tenant_id,
                    order_item_id=order_item.id,
                    **snapshot,
                )
            )
        if line.product.track_inventory:
            # Customer-order allocations were checked excluding their own reservation.
            parts = line.lot_allocations or []
            if not line.product.track_lots and parts:
                raise lots.lot_error("El control de lotes cambió; revisa la venta pendiente")
            if line.product.track_lots and line.lot_allocations is None:
                raise lots.lot_error("Selecciona los lotes de la venta", "LOT_SELECTION_REQUIRED")
            movement = repo.create_inventory_movement(
                db,
                tenant_id=tenant_id,
                product_id=line.product.id,
                order_id=order.id,
                quantity_delta=-line.quantity,
                order_item_id=order_item.id,
                lot_tracked=line.product.track_lots,
            )
            lots.attach(db, movement, parts, required=line.product.track_lots)
        options = [snap["modifier_option_id"] for snap in line.modifier_snapshots]
        consumed.append((order_item, line.product, options))
    recipes_service.consume_for_sale(db, tenant_id=tenant_id, order=order, lines=consumed)

    for payment_entry, (amount, tendered, change_due) in zip(
        payments, validated_payments, strict=True
    ):
        repo.create_payment(
            db,
            tenant_id=tenant_id,
            order_id=order.id,
            method=payment_entry.method,
            amount=amount,
            amount_tendered=tendered,
            change_due=change_due,
            reference=payment_entry.reference,
            split_group=payment_entry.split_group,
        )
    for method, amount in applied_deposits:
        repo.create_payment(
            db,
            tenant_id=tenant_id,
            order_id=order.id,
            method=method,
            amount=amount,
            amount_tendered=None,
            change_due=Decimal("0.00"),
            reference="Anticipo",
            deposit_applied=True,
        )
    fiscal_repo.capture_baseline_snapshot(db, tenant_id=tenant_id, order=order)
    # Points are credited with the sale; a busy ledger leaves them for loyalty processing.
    loyalty_service.settle_sale(db, tenant_id, order)
    return order


DISCOUNT_FORBIDDEN = (
    "Aplicar un descuento requiere autorización de un gerente o del propietario"
)
TAX_RATE_FORBIDDEN = (
    "La tasa de impuesto debe ser la configurada para el negocio; cambiarla requiere "
    "autorización de un gerente o del propietario"
)


def _can_adjust_pricing(db: Session, *, tenant_id: UUID, user_id: UUID) -> bool:
    """Resolve ORDERS_DISCOUNT from the server-side membership, never the client."""
    from app.auth.models import Membership

    membership = (
        db.query(Membership)
        .filter(
            Membership.tenant_id == tenant_id,
            Membership.user_id == user_id,
            Membership.is_active.is_(True),
        )
        .first()
    )
    return membership is not None and has_permission(membership.role, Permission.ORDERS_DISCOUNT)


def _default_tax_rate(db: Session, *, tenant_id: UUID) -> Decimal:
    settings = business_settings_repo.get_receipt_settings(db, tenant_id=tenant_id)
    return Decimal(settings.default_tax_rate) if settings else Decimal("0.00")


def create_order(
    db: Session,
    *,
    tenant_id: UUID,
    user_id: UUID,
    body: OrderCreate,
    idempotency_key: str,
    client_uuid: UUID | None = None,
    link_to_open_shift: bool = True,
    shift_id: UUID | None = None,
    occurred_at: datetime | None = None,
    external_transaction: bool = False,
    can_adjust_pricing: bool | None = None,
    discount_resolver: Callable[[Decimal], Decimal] | None = None,
) -> tuple[int, dict[str, Any]]:
    """Create a completed sale.

    ``can_adjust_pricing`` is ORDERS_DISCOUNT for the acting user (resolved from
    the membership when not given). Online sales without it are rejected (403)
    when they carry a manual discount or a tax rate other than the tenant
    default. Offline syncs (``client_uuid``) are never rejected for these
    controls because they were already charged; they are audited for review
    instead, together with frozen unit prices that differ from the catalog.
    """
    # The dedicated online reward checkout reserves its own idempotency key and
    # commits the sale together with its points debit. Existing online/offline
    # callers retain the original idempotency and transaction behavior.
    if external_transaction and (
        client_uuid is not None or not link_to_open_shift
        or shift_id is not None or occurred_at is not None
    ):
        raise bad_request("El canje de recompensa sólo está disponible en línea")
    # Exclude newly defaulted fields to retain old idempotency hashes.
    payload = body.model_dump(mode="json", exclude={"customer_id", "discount_amount", "tax_rate"})
    for item_payload in payload["items"]:
        if item_payload.get("lot_allocations") is None:
            item_payload.pop("lot_allocations", None)
        if item_payload.get("unit_price_amount") is None:
            item_payload.pop("unit_price_amount", None)
        if item_payload.get("split_group") is None:
            item_payload.pop("split_group", None)
    for payment_payload in payload["payments"]:
        if payment_payload.get("split_group") is None:
            payment_payload.pop("split_group", None)
    if body.customer_id is not None:
        payload["customer_id"] = str(body.customer_id)
    if body.discount_amount:
        payload["discount_amount"] = str(body.discount_amount)
    if body.tax_rate:
        payload["tax_rate"] = str(body.tax_rate)
    if client_uuid:
        from app.branches.scope import active_branch_id, tenant_wide_branches

        with tenant_wide_branches(db):
            previous = repo.get_order_by_client_uuid(
                db, tenant_id=tenant_id, client_uuid=client_uuid
            )
        if previous is not None and previous.branch_id != active_branch_id(db, tenant_id):
            raise bad_request("La venta ya está registrada en otra sucursal")
    if client_uuid:
        payload["client_uuid"] = str(client_uuid)
    stored = None if external_transaction else _stored_response(
        db, tenant_id=tenant_id, idempotency_key=idempotency_key, payload=payload
    )
    if stored:
        return stored

    if client_uuid:
        existing = repo.get_order_by_client_uuid(db, tenant_id=tenant_id, client_uuid=client_uuid)
        if existing:
            return 200, _order_body(db, tenant_id=tenant_id, order=existing)

    if body.customer_id is not None:
        from app.customers.models import Customer

        customer = (
            db.query(Customer)
            .filter(
                Customer.tenant_id == tenant_id,
                Customer.id == body.customer_id,
                Customer.is_active.is_(True),
            )
            .first()
        )
        if customer is None:
            raise not_found("Cliente no encontrado")

    # Pricing controls. The reward checkout (external_transaction) rejects any
    # client discount and substitutes the reward's server-side amount, so only
    # its tax rate is subject to the check.
    review_reasons: list[str] = []
    default_tax_rate: Decimal | None = None
    if can_adjust_pricing is None:
        can_adjust_pricing = _can_adjust_pricing(db, tenant_id=tenant_id, user_id=user_id)
    if not can_adjust_pricing:
        if body.discount_amount > 0 and not external_transaction:
            if client_uuid is None:
                raise forbidden(DISCOUNT_FORBIDDEN)
            review_reasons.append("discount_without_permission")
        default_tax_rate = _default_tax_rate(db, tenant_id=tenant_id)
        if body.tax_rate != default_tax_rate:
            if client_uuid is None:
                raise forbidden(TAX_RATE_FORBIDDEN)
            review_reasons.append("tax_rate_without_permission")

    # Acquire every product lock with one SELECT ... ORDER BY id FOR UPDATE.
    # Two checkouts containing A/B and B/A therefore cannot deadlock while
    # waiting on the same product rows, while receipt line order still follows
    # the client's cart below.
    product_ids = sorted({item.product_id for item in body.items}, key=lambda value: value.int)
    locked_products = repo.get_active_products_for_update(
        db, tenant_id=tenant_id, product_ids=product_ids
    )
    if len(locked_products) != len(product_ids):
        raise not_found("No encontramos este producto. Actualiza el catálogo e intenta de nuevo.")
    not_sellable = [p for p in locked_products.values() if not p.is_sellable]
    if not_sellable:
        # An offline sale already happened at the counter: keep it and flag it
        # for review instead of losing it because the catalog changed later.
        if client_uuid is None:
            raise HTTPException(
                status_code=422,
                detail={
                    "code": "PRODUCT_NOT_SELLABLE",
                    "product_id": str(not_sellable[0].id),
                    "message": f"{not_sellable[0].name} es un insumo y no se vende en caja.",
                },
            )
        review_reasons.append("product_not_sellable")

    priced_modifiers = modifier_service.validate_and_price_modifiers_batch(
        db,
        tenant_id=tenant_id,
        lines=[(item.product_id, item.modifier_option_ids) for item in body.items],
    )
    priced_items: list[PricedOrderLine] = []
    price_mismatches: list[dict[str, Any]] = []
    # Aggregate requested quantities per product so multiple cart lines
    # for the same product (e.g. with different modifiers) collectively
    # validate against current on-hand.
    quantity_by_product: dict[UUID, int] = {}
    for line_index, (item, (price_delta, modifier_snapshots)) in enumerate(
        zip(body.items, priced_modifiers, strict=True)
    ):
        product = locked_products[item.product_id]
        if item.unit_price_amount is not None and client_uuid is None:
            raise bad_request(
                "No pudimos usar los precios guardados en el dispositivo. Actualiza la página e "
                "intenta de nuevo."
            )
        catalog_price = calculator.money(product.price_amount + price_delta)
        effective_price = (
            calculator.money(item.unit_price_amount)
            if item.unit_price_amount is not None
            else catalog_price
        )
        if effective_price != catalog_price:
            price_mismatches.append(
                {
                    "line": line_index,
                    "product_id": str(product.id),
                    "charged_unit_price": str(effective_price),
                    "catalog_unit_price": str(catalog_price),
                }
            )
        line_total = calculator.line_total(effective_price, item.quantity)
        priced_items.append(
            PricedOrderLine(
                product=product,
                product_name=product.name,
                quantity=item.quantity,
                unit_price=effective_price,
                line_total=line_total,
                modifier_snapshots=modifier_snapshots,
                lot_allocations=item.lot_allocations,
            )
        )
        if product.track_inventory:
            quantity_by_product[product.id] = quantity_by_product.get(product.id, 0) + item.quantity
    if price_mismatches:
        review_reasons.append("unit_price_differs_from_catalog")

    # Out-of-stock guard: prevent selling tracked products below zero.
    if quantity_by_product:
        from app.customer_orders import repository as customer_order_repo

        tracked_ids = list(quantity_by_product)
        on_hand_by_product = inventory_repo.stock_on_hand_for_products(
            db, tenant_id=tenant_id, product_ids=tracked_ids
        )
        reserved_by_product = customer_order_repo.active_reserved_for_products(
            db, tenant_id=tenant_id, product_ids=tracked_ids
        )
        # Pieces already served to a table that has not paid are held too (ADR-047).
        from app.dining import service as dining_service

        for product_id, held in dining_service.held_for_products(
            db, tenant_id=tenant_id, product_ids=tracked_ids
        ).items():
            reserved_by_product[product_id] = reserved_by_product.get(product_id, 0) + held
        for product_id, requested_qty in quantity_by_product.items():
            on_hand = on_hand_by_product.get(product_id, 0)
            reserved = reserved_by_product.get(product_id, 0)
            available = max(0, on_hand - reserved)
            if requested_qty > available:
                raise HTTPException(
                    status_code=422,
                    detail={
                        "code": "OUT_OF_STOCK",
                        "product_id": str(product_id),
                        "available": available,
                        "reserved": reserved,
                        "requested": requested_qty,
                        "message": (
                            "No hay stock suficiente para vender este producto. "
                            "Actualiza inventario antes de cobrar."
                        ),
                    },
                )

    if discount_resolver is not None:
        # A coupon checkout (external transaction) prices its discount from the
        # server's own subtotal, never from a client amount.
        body = body.model_copy(update={"discount_amount": discount_resolver(
            calculator.order_total([line.line_total for line in priced_items])
        )})
    try:
        subtotal, tax, total, allocated_totals = calculator.sale_pricing(
            [line.line_total for line in priced_items], body.discount_amount, body.tax_rate
        )
    except ValueError as exc:
        raise bad_request(str(exc)) from exc
    validated_payments = _validate_payments(body.payments, total)
    validate_split_groups(
        [item.split_group for item in body.items], allocated_totals, body.payments
    )

    # Attribute real-time sales to the open shift so their cash counts toward
    # the drawer's expected cash. Offline syncs pass link_to_open_shift=False
    # plus a tenant-verified shift_id captured at ring time (or None): they
    # were rung in a past (possibly closed) shift and must not inflate the
    # current drawer.
    # NOTE: shift_id and occurred_at must never enter the idempotency payload
    # hash above — replays of pre-deploy queue items (which lacked these
    # fields) would otherwise be rejected as "Idempotency key reused with
    # different request body".
    if link_to_open_shift:
        has_cash_payment = any(payment.method == "cash" for payment in body.payments)
        open_shift = (
            shifts_repo.get_open_shift_for_update(db, tenant_id=tenant_id)
            if has_cash_payment
            else shifts_repo.get_open_shift(db, tenant_id=tenant_id)
        )
        if has_cash_payment and not open_shift:
            # Product decision: cash must land in an open drawer so the
            # shift's expected cash always reconciles. Mirrors the cash
            # refund rule below.
            raise bad_request("Para cobrar en efectivo, abre un turno de caja primero.")
        shift_id = open_shift.id if open_shift else None

    order = repo.create_order(
        db,
        tenant_id=tenant_id,
        user_id=user_id,
        subtotal_amount=subtotal,
        total_amount=total,
        discount_amount=body.discount_amount,
        tax_rate=body.tax_rate,
        tax_amount=tax,
        customer_id=body.customer_id,
        client_uuid=client_uuid,
        shift_id=shift_id,
        occurred_at=_clamp_occurred_at(occurred_at),
    )
    net_lines = calculator.allocate_amount(
        [line.line_total for line in priced_items], subtotal - body.discount_amount
    )
    order_items: list[OrderItem] = [
        repo.create_order_item(
            db,
            tenant_id=tenant_id,
            order_id=order.id,
            product=line.product,
            quantity=line.quantity,
            unit_price_amount=line.unit_price,
            line_total_amount=allocated_total,
            discount_amount=line.line_total - net_line,
            tax_amount=allocated_total - net_line,
            flush=False,
            split_group=item_body.split_group,
        )
        for line, allocated_total, net_line, item_body in zip(
            priced_items, allocated_totals, net_lines, body.items, strict=True
        )
    ]
    # One batched INSERT for the lines. Rows below reference them by FK and the
    # ORM has no relationship() to order those inserts within a single flush.
    db.flush()
    modifiers_by_item: dict[UUID, list[OrderItemModifier]] = {}
    for line, order_item in zip(priced_items, order_items, strict=True):
        item_modifiers = [
            OrderItemModifier(
                id=uuid4(),
                tenant_id=tenant_id,
                order_item_id=order_item.id,
                **snap,
            )
            for snap in line.modifier_snapshots
        ]
        db.add_all(item_modifiers)
        modifiers_by_item[order_item.id] = item_modifiers
        if line.product.track_inventory:
            parts = lots.choose(db, line.product, line.quantity, line.lot_allocations)
            lot_tracked = line.product.track_lots
            movement = repo.create_inventory_movement(
                db,
                tenant_id=tenant_id,
                product_id=line.product.id,
                order_id=order.id,
                quantity_delta=-line.quantity,
                lot_tracked=lot_tracked,
                order_item_id=order_item.id,
                # Lot allocations need the persisted movement (id and branch).
                flush=lot_tracked,
            )
            if lot_tracked:
                lots.attach(db, movement, parts, required=True)
    # Prepared-at-sale products move their ingredients and freeze the recipe cost.
    recipes_service.consume_for_sale(
        db,
        tenant_id=tenant_id,
        order=order,
        lines=[
            (order_item, line.product,
             [snap["modifier_option_id"] for snap in line.modifier_snapshots])
            for line, order_item in zip(priced_items, order_items, strict=True)
        ],
    )
    # Products with a station go to the preparation queue (none: nothing happens).
    prep_service.queue_sale(
        db,
        tenant_id=tenant_id,
        order=order,
        products=[line.product for line in priced_items],
        synced_offline=client_uuid is not None,
    )

    payments = [
        repo.create_payment(
            db,
            tenant_id=tenant_id,
            order_id=order.id,
            method=payment_entry.method,
            amount=amount,
            amount_tendered=tendered,
            change_due=change_due,
            reference=payment_entry.reference,
            split_group=payment_entry.split_group,
            flush=False,
        )
        for payment_entry, (amount, tendered, change_due) in zip(
            body.payments, validated_payments, strict=True
        )
    ]
    db.flush()

    fiscal_repo.capture_baseline_snapshot(db, tenant_id=tenant_id, order=order)
    # Points are credited with the sale; a busy ledger leaves them for loyalty processing.
    loyalty_service.settle_sale(db, tenant_id, order)

    # A sale created in this transaction cannot have a reward redemption yet;
    # the reward checkout attaches it afterwards.
    response_body = _order_body_from_rows(
        db,
        tenant_id=tenant_id,
        order=order,
        items=order_items,
        payments=payments,
        modifiers=modifiers_by_item,
        loyalty_reward=None,
    )
    audit_service.log(
        db,
        action="orders.create",
        tenant_id=tenant_id,
        user_id=user_id,
        resource_type="order",
        resource_id=order.id,
        changes=response_body,
    )
    if review_reasons:
        # Offline sale accepted as charged; leave evidence for the owner to review.
        audit_service.log(
            db,
            action="orders.pricing_review",
            tenant_id=tenant_id,
            user_id=user_id,
            resource_type="order",
            resource_id=order.id,
            changes={
                "client_uuid": str(client_uuid) if client_uuid else None,
                "reasons": review_reasons,
                "discount_amount": str(body.discount_amount),
                "tax_rate": str(body.tax_rate),
                "default_tax_rate": (
                    str(default_tax_rate) if default_tax_rate is not None else None
                ),
                "price_mismatches": price_mismatches,
            },
        )
    if not external_transaction:
        _store_response(
            db,
            tenant_id=tenant_id,
            idempotency_key=idempotency_key,
            payload=payload,
            status_code=201,
            response_body=response_body,
        )
        db.commit()
    return 201, response_body


def get_order(db: Session, *, tenant_id: UUID, order_id: UUID) -> dict[str, Any]:
    order = repo.get_order(db, tenant_id=tenant_id, order_id=order_id)
    if not order:
        raise not_found("No encontramos esta venta. Actualiza la lista de ventas.")
    return _order_body(db, tenant_id=tenant_id, order=order)


def get_receipt(db: Session, *, tenant_id: UUID, order_id: UUID) -> dict[str, Any]:
    from app.coupons.service import order_coupon
    from app.loyalty.rewards import order_reward

    order = repo.get_order(db, tenant_id=tenant_id, order_id=order_id)
    if not order:
        raise not_found("No encontramos esta venta. Actualiza la lista de ventas.")

    items = repo.list_order_items(db, tenant_id=tenant_id, order_id=order_id)
    payments = repo.list_payments(db, tenant_id=tenant_id, order_id=order_id)
    refunds = repo.list_refunds(db, tenant_id=tenant_id, order_id=order_id)
    void = repo.get_void(db, tenant_id=tenant_id, order_id=order_id)
    tenant = tenant_repo.get_by_id(db, tenant_id)
    receipt_settings = business_settings_repo.get_receipt_settings(db, tenant_id=tenant_id)
    modifiers = repo.order_item_modifiers_for_items(
        db, tenant_id=tenant_id, item_ids=[item.id for item in items]
    )
    refund_items = repo.refund_items_for_refunds(
        db, tenant_id=tenant_id, refund_ids=[refund.id for refund in refunds]
    )
    refund_payments = repo.refund_payments_for_refunds(db, tenant_id=tenant_id, refunds=refunds)

    total_tendered = calculator.money(
        sum(p.amount_tendered_amount for p in payments if p.amount_tendered_amount is not None)
    )
    total_change = calculator.money(sum(p.change_due_amount for p in payments))

    return {
        "loyalty_reward": order_reward(db, tenant_id, order.id),
        "coupon": order_coupon(db, tenant_id=tenant_id, order_id=order.id),
        "order_id": str(order.id),
        "receipt_number": str(order.id).replace("-", "")[-8:].upper(),
        # Short daily number to call the customer when the order is ready.
        "prep_number": prep_service.number_for_sale(db, tenant_id=tenant_id, order_id=order.id),
        "tenant_name": tenant.name if tenant else "",
        "paper_width_mm": receipt_settings.paper_width_mm if receipt_settings else 80,
        # Ring-time so the receipt shows when the sale happened, not when an
        # offline sale later synced.
        "created_at": (order.occurred_at or order.created_at).isoformat(),
        "status": order.status,
        "items": [
            {
                "product_name": item.product_name,
                "quantity": item.quantity,
                "unit_price_amount": str(item.unit_price_amount),
                "line_total_amount": str(item.line_total_amount),
                "modifiers": _modifier_bodies(modifiers[item.id]),
                "split_group": item.split_group,
            }
            for item in items
        ],
        "customer_id": str(order.customer_id) if order.customer_id else None,
        "discount_amount": str(order.discount_amount),
        "tax_rate": str(order.tax_rate),
        "tax_amount": str(order.tax_amount),
        "subtotal_amount": str(order.subtotal_amount),
        "total_amount": str(order.total_amount),
        "payments": [_payment_body(p) for p in payments],
        "total_tendered": str(total_tendered),
        "total_change": str(total_change),
        "refunds": [
            {
                "id": str(r.id),
                "reason": r.reason,
                "refunded_amount": str(r.refunded_amount),
                "payments": refund_payments[r.id],
                "created_at": r.created_at.isoformat(),
                "items": [
                    {
                        "order_item_id": str(ri.order_item_id),
                        "quantity": ri.quantity,
                        "unit_price_amount": str(ri.unit_price_amount),
                        "line_total_amount": str(ri.line_total_amount),
                        "restocked_quantity": ri.restocked_quantity,
                    }
                    for ri in refund_items[r.id]
                ],
            }
            for r in refunds
        ],
        "void": {
            "id": str(void.id),
            "reason": void.reason,
            "created_at": void.created_at.isoformat(),
        }
        if void
        else None,
    }


def create_refund(
    db: Session,
    *,
    tenant_id: UUID,
    user_id: UUID,
    order_id: UUID,
    body: RefundCreate,
    idempotency_key: str,
) -> tuple[int, dict[str, Any]]:
    from app.loyalty.rewards import lock_reward_reversal, return_reward

    lock_reward_reversal(db, tenant_id, order_id)
    # Preserve hashes captured by pre-allocation clients and app versions.
    payload = body.model_dump(mode="json", exclude_none=True)
    payload["order_id"] = str(order_id)
    stored = _stored_response(
        db, tenant_id=tenant_id, idempotency_key=idempotency_key, payload=payload
    )
    if stored:
        if stored[0] == 409 and stored[1].get("refund_intent_cancelled") is True:
            raise conflict("Esta devolución se canceló sin registrar movimientos; revisa la venta.")
        return stored

    order = repo.get_order_for_update(db, tenant_id=tenant_id, order_id=order_id)
    if not order:
        raise not_found("No encontramos esta venta. Actualiza la lista de ventas.")

    if fiscal_repo.live_cfdi_reservation(db, tenant_id=tenant_id, order_id=order_id):
        raise conflict("Cancela o resuelve el CFDI vigente antes de devolver esta venta.")

    if order.status == "voided":
        raise bad_request("No puedes devolver una venta anulada.")

    existing_void = repo.get_void(db, tenant_id=tenant_id, order_id=order_id)
    if existing_void:
        raise bad_request("No puedes devolver una venta anulada.")

    all_items = repo.list_order_items(db, tenant_id=tenant_id, order_id=order_id)
    reversal_products = {
        p.id: p
        for p in db.query(Product)
        .filter(
            Product.tenant_id == tenant_id, Product.id.in_({item.product_id for item in all_items})
        )
        .order_by(Product.id)
        .with_for_update()
        .all()
    }
    items_by_id = {item.id: item for item in all_items}

    refund_lines = []
    total_refunded = Decimal("0.00")

    # Normalize repeated lines before checking the per-order-item ceiling. A
    # client may send the same line more than once, but the combined quantity
    # must never exceed what remains refundable.
    requested_by_item: dict[UUID, int] = {}
    restock_by_item: dict[UUID, bool] = {}
    for refund_item in body.items:
        requested_by_item[refund_item.order_item_id] = (
            requested_by_item.get(refund_item.order_item_id, 0) + refund_item.quantity
        )
        # Omitted means the previous rule: restore what the sale consumed.
        restock = refund_item.restock is not False
        if restock_by_item.setdefault(refund_item.order_item_id, restock) != restock:
            raise bad_request(
                "Indica una sola vez si cada producto devuelto regresa al inventario"
            )

    existing_refunds = repo.list_refunds(db, tenant_id=tenant_id, order_id=order_id)
    refunded_by_item: dict[UUID, int] = {}
    for existing_refund in existing_refunds:
        for existing_item in repo.list_refund_items(db, refund_id=existing_refund.id):
            refunded_by_item[existing_item.order_item_id] = (
                refunded_by_item.get(existing_item.order_item_id, 0) + existing_item.quantity
            )

    for order_item_id, requested_quantity in requested_by_item.items():
        order_item = items_by_id.get(order_item_id)
        if not order_item:
            raise bad_request(
                "No encontramos uno de los productos de esta venta. Actualiza la venta e intenta "
                "de nuevo."
            )

        refunded_qty = refunded_by_item.get(order_item_id, 0)
        if refunded_qty + requested_quantity > order_item.quantity:
            available = order_item.quantity - refunded_qty
            raise HTTPException(
                status_code=422,
                detail={
                    "code": "REFUND_QTY_EXCEEDS_AVAILABLE",
                    "available": available,
                    "requested": requested_quantity,
                    "message": (
                        f"La cantidad excede lo disponible para devolución (máx. {available})."
                    ),
                },
            )

        line_total = calculator.refund_line_total(
            order_item.line_total_amount, order_item.quantity, refunded_qty, requested_quantity
        )
        refund_lines.append((order_item, requested_quantity, line_total))
        total_refunded = calculator.money(total_refunded + line_total)

    # Money integrity: a refund can only be paid back through a method that
    # actually collected money for this order, and never more than was collected
    # in that method minus what has already been refunded to it. This blocks a
    # transfer-only order from draining the cash drawer, and blocks
    # over-refunding a split payment's cash portion.
    refund_payments = (
        {payment.method: calculator.money(payment.amount) for payment in body.refund_payments}
        if body.refund_payments is not None
        else {body.refund_payment_method: total_refunded}
    )
    if calculator.order_total(list(refund_payments.values())) != total_refunded:
        raise bad_request("La distribución de la devolución debe coincidir con su importe")
    collected = repo.collected_by_method(db, tenant_id=tenant_id, order_id=order_id)
    already_refunded = repo.refunded_by_method(db, tenant_id=tenant_id, order_id=order_id)
    for method, amount in refund_payments.items():
        available_in_method = calculator.money(
            collected.get(method, Decimal("0.00")) - already_refunded.get(method, Decimal("0.00"))
        )
        if amount > available_in_method:
            raise HTTPException(
                status_code=422,
                detail={
                    "code": "REFUND_METHOD_EXCEEDS_COLLECTED",
                    "method": method,
                    "available": str(available_in_method),
                    "requested": str(amount),
                    "message": (
                        "No puedes devolver por este método más de lo que se cobró "
                        f"en él (máx. {available_in_method})."
                    ),
                },
            )

    cash_amount = refund_payments.get("cash", Decimal("0.00"))
    cash_refund_shift = None
    if cash_amount > 0:
        cash_refund_shift = shifts_repo.get_open_shift_for_update(db, tenant_id=tenant_id)
        if not cash_refund_shift:
            raise bad_request("Para devolver efectivo de la caja, abre un turno primero.")

    refund = repo.create_refund(
        db,
        tenant_id=tenant_id,
        order_id=order_id,
        user_id=user_id,
        reason=body.reason,
        refunded_amount=total_refunded,
        refund_payment_method=next(iter(refund_payments)) if len(refund_payments) == 1 else None,
    )

    for method, amount in refund_payments.items():
        if amount > 0:
            repo.create_refund_payment(
                db, tenant_id=tenant_id, refund_id=refund.id, method=method, amount=amount
            )

    for order_item, quantity, line_total in refund_lines:
        restorable_quantity = repo.restorable_inventory_quantity(
            db,
            tenant_id=tenant_id,
            order_id=order_id,
            product_id=order_item.product_id,
        )
        quantity_to_restore = (
            0
            if order_item.lot_tracked or not restock_by_item[order_item.id]
            else min(quantity, restorable_quantity)
        )
        repo.create_refund_item(
            db,
            tenant_id=tenant_id,
            refund_id=refund.id,
            order_item_id=order_item.id,
            quantity=quantity,
            unit_price_amount=order_item.unit_price_amount,
            line_total_amount=line_total,
            restocked_quantity=quantity_to_restore,
        )
        if quantity_to_restore:
            product = reversal_products[order_item.product_id]
            _validate_movement_range(
                quantity_delta=quantity_to_restore,
                stock_on_hand=inventory_repo.stock_on_hand(
                    db, tenant_id=tenant_id, product_id=product.id
                )
                + quantity_to_restore,
            )
            movement = repo.create_inventory_movement(
                db,
                tenant_id=tenant_id,
                product_id=order_item.product_id,
                order_id=order_id,
                quantity_delta=quantity_to_restore,
                order_item_id=order_item.id,
                lot_tracked=product.track_lots,
            )
            parts = (
                [
                    LotAllocation(
                        lot_id=lots.unknown_lot(db, product).id, quantity=quantity_to_restore
                    )
                ]
                if product.track_lots
                else []
            )
            lots.attach(db, movement, parts, required=product.track_lots)

    refund_items = repo.list_refund_items(db, refund_id=refund.id)
    response_body = {
        "id": str(refund.id),
        "order_id": str(refund.order_id),
        "reason": refund.reason,
        "refunded_amount": str(refund.refunded_amount),
        "payments": [
            {"method": method, "amount": str(amount)}
            for method, amount in refund_payments.items() if amount > 0
        ],
        "items": [
            {
                "id": str(ri.id),
                "order_item_id": str(ri.order_item_id),
                "quantity": ri.quantity,
                "unit_price_amount": str(ri.unit_price_amount),
                "line_total_amount": str(ri.line_total_amount),
                "restocked_quantity": ri.restocked_quantity,
            }
            for ri in refund_items
        ],
        "created_at": refund.created_at.isoformat(),
    }

    if cash_refund_shift:
        movement = shifts_repo.create_cash_movement(
            db,
            tenant_id=tenant_id,
            shift_id=cash_refund_shift.id,
            type="refund_payout",
            amount=cash_amount,
            reason="refund_payout",
            user_id=user_id,
        )
        audit_service.log(
            db,
            action="shifts.cash_movement",
            tenant_id=tenant_id,
            user_id=user_id,
            resource_type="cash_movement",
            resource_id=movement.id,
            changes={
                "id": str(movement.id),
                "shift_id": str(movement.shift_id),
                "type": movement.type,
                "amount": str(movement.amount),
                "reason": movement.reason,
                "refund_id": str(refund.id),
                "order_id": str(order_id),
                "created_at": movement.created_at.isoformat(),
            },
        )

    return_reward(db, tenant_id, user_id, order_id)
    loyalty_service.settle_sale(db, tenant_id, order)
    audit_service.log(
        db,
        action="orders.refund",
        tenant_id=tenant_id,
        user_id=user_id,
        resource_type="refund",
        resource_id=refund.id,
        changes=response_body,
    )
    _store_response(
        db,
        tenant_id=tenant_id,
        idempotency_key=idempotency_key,
        payload=payload,
        status_code=201,
        response_body=response_body,
    )
    db.commit()
    return 201, response_body


def reconcile_refund(
    db: Session, *, tenant_id: UUID, user_id: UUID, order_id: UUID,
    body: RefundCreate, idempotency_key: str,
) -> dict[str, Any]:
    """Resolve or cancel a single uncertain attempt, serializing with checkout.

    A missing response is not proof that the original request never committed.
    Reserving its same key either waits for that commit or prevents a delayed
    original request from performing a mutation after we confirm cancellation.
    """
    from app.loyalty.rewards import lock_reward_reversal

    # Match create_refund's lock order: loyalty -> key -> source order.
    lock_reward_reversal(db, tenant_id, order_id)
    payload = body.model_dump(mode="json", exclude_none=True)
    payload["order_id"] = str(order_id)
    stored = _stored_response(
        db, tenant_id=tenant_id, idempotency_key=idempotency_key, payload=payload
    )
    if not repo.get_order_for_update(db, tenant_id=tenant_id, order_id=order_id):
        raise not_found("No encontramos esta venta. Actualiza la lista de ventas.")
    if stored:
        status, response = stored
        if status == 409 and response.get("refund_intent_cancelled") is True:
            result = {"status": "cancelled", "refund": None}
        elif status in (200, 201) and response.get("order_id") == str(order_id):
            result = {"status": "confirmed", "refund": response}
        else:
            raise conflict("No pudimos confirmar esta devolución; conserva su operación pendiente.")
        db.commit()
        return result
    _store_response(
        db, tenant_id=tenant_id, idempotency_key=idempotency_key, payload=payload,
        status_code=409, response_body={"refund_intent_cancelled": True},
    )
    audit_service.log(
        db, action="orders.refund_reconcile", tenant_id=tenant_id, user_id=user_id,
        resource_type="order", resource_id=order_id, changes={"outcome": "cancelled"},
    )
    db.commit()
    return {"status": "cancelled", "refund": None}


def list_refunds(db: Session, *, tenant_id: UUID, order_id: UUID) -> list[dict[str, Any]]:
    refunds = repo.list_refunds(db, tenant_id=tenant_id, order_id=order_id)
    payments = repo.refund_payments_for_refunds(db, tenant_id=tenant_id, refunds=refunds)
    return [
        {
            "id": str(r.id),
            "order_id": str(r.order_id),
            "reason": r.reason,
            "refunded_amount": str(r.refunded_amount),
            "payments": payments[r.id],
            "items": [
                {
                    "id": str(ri.id),
                    "order_item_id": str(ri.order_item_id),
                    "quantity": ri.quantity,
                    "unit_price_amount": str(ri.unit_price_amount),
                    "line_total_amount": str(ri.line_total_amount),
                    "restocked_quantity": ri.restocked_quantity,
                }
                for ri in repo.list_refund_items(db, refund_id=r.id)
            ],
            "created_at": r.created_at.isoformat(),
        }
        for r in refunds
    ]


def get_refund(db: Session, *, tenant_id: UUID, refund_id: UUID) -> dict[str, Any]:
    refund = repo.get_refund(db, tenant_id=tenant_id, refund_id=refund_id)
    if not refund:
        raise not_found("No encontramos esta devolución. Actualiza la venta.")

    items = repo.list_refund_items(db, refund_id=refund.id)
    return {
        "id": str(refund.id),
        "order_id": str(refund.order_id),
        "reason": refund.reason,
        "refunded_amount": str(refund.refunded_amount),
        "payments": repo.refund_payments_for_refunds(
            db, tenant_id=tenant_id, refunds=[refund]
        )[refund.id],
        "items": [
            {
                "id": str(ri.id),
                "order_item_id": str(ri.order_item_id),
                "quantity": ri.quantity,
                "unit_price_amount": str(ri.unit_price_amount),
                "line_total_amount": str(ri.line_total_amount),
                "restocked_quantity": ri.restocked_quantity,
            }
            for ri in items
        ],
        "created_at": refund.created_at.isoformat(),
    }


def create_void(
    db: Session,
    *,
    tenant_id: UUID,
    user_id: UUID,
    order_id: UUID,
    reason: str,
    not_delivered: bool | None = None,
    idempotency_key: str,
) -> tuple[int, dict[str, Any]]:
    from app.loyalty.rewards import lock_reward_reversal, return_reward

    lock_reward_reversal(db, tenant_id, order_id)
    payload = {"order_id": str(order_id), "reason": reason}
    if not_delivered is not None:
        payload["not_delivered"] = not_delivered
    stored = _stored_response(
        db, tenant_id=tenant_id, idempotency_key=idempotency_key, payload=payload
    )
    if stored:
        return stored

    order = repo.get_order_for_update(db, tenant_id=tenant_id, order_id=order_id)
    if not order:
        raise not_found("No encontramos esta venta. Actualiza la lista de ventas.")

    if fiscal_repo.live_cfdi_reservation(db, tenant_id=tenant_id, order_id=order_id):
        raise conflict("Cancela o resuelve el CFDI vigente antes de anular esta venta.")

    if order.status == "voided":
        raise bad_request("Esta venta ya está anulada.")

    existing_refunds = repo.list_refunds(db, tenant_id=tenant_id, order_id=order_id)
    if existing_refunds:
        raise bad_request(
            "No puedes anular una venta que ya tiene devoluciones. Devuelve los productos "
            "restantes."
        )

    existing_void = repo.get_void(db, tenant_id=tenant_id, order_id=order_id)
    if existing_void:
        raise bad_request("Esta venta ya está anulada.")

    items = repo.list_order_items(db, tenant_id=tenant_id, order_id=order_id)
    reversal_products = {
        p.id: p
        for p in db.query(Product)
        .filter(Product.tenant_id == tenant_id, Product.id.in_({item.product_id for item in items}))
        .order_by(Product.id)
        .with_for_update()
        .all()
    }
    if any(item.lot_tracked for item in items) and not_delivered is None:
        raise bad_request("Confirma si el producto se entregó antes de anular la venta")
    void = repo.create_void(
        db,
        tenant_id=tenant_id,
        order_id=order_id,
        user_id=user_id,
        reason=reason,
    )

    order.status = "voided"
    db.add(order)
    prep_service.cancel_for_sale(db, tenant_id=tenant_id, order_id=order.id)
    from app.coupons import service as coupon_service
    from app.dining import service as dining_service

    dining_service.cancel_for_sale(db, tenant_id=tenant_id, order_id=order.id)

    coupon_service.release_for_sale(db, tenant_id=tenant_id, order_id=order.id)

    items = repo.list_order_items(db, tenant_id=tenant_id, order_id=order_id)
    for item in items:
        restorable_quantity = repo.restorable_inventory_quantity(
            db,
            tenant_id=tenant_id,
            order_id=order_id,
            product_id=item.product_id,
        )
        quantity_to_restore = (
            0 if item.lot_tracked and not not_delivered else min(item.quantity, restorable_quantity)
        )
        if quantity_to_restore:
            product = reversal_products[item.product_id]
            if item.lot_tracked and not product.track_lots:
                raise lots.lot_error(
                    "Reactiva los lotes del producto antes de reponer una venta anulada"
                )
            parts = (
                lots.original_parts(db, tenant_id, item.id)
                if item.lot_tracked
                else (
                    [
                        LotAllocation(
                            lot_id=lots.unknown_lot(db, product).id, quantity=quantity_to_restore
                        )
                    ]
                    if product.track_lots
                    else []
                )
            )
            if item.lot_tracked:
                parts = lots.split(parts, quantity_to_restore)
            _validate_movement_range(
                quantity_delta=quantity_to_restore,
                stock_on_hand=inventory_repo.stock_on_hand(
                    db, tenant_id=tenant_id, product_id=product.id
                )
                + quantity_to_restore,
            )
            movement = repo.create_inventory_movement(
                db,
                tenant_id=tenant_id,
                product_id=item.product_id,
                order_id=order_id,
                quantity_delta=quantity_to_restore,
                order_item_id=item.id,
                lot_tracked=product.track_lots,
            )
            lots.attach(db, movement, parts, required=product.track_lots)

    recipes_service.reverse_consumption(
        db, tenant_id=tenant_id, order_id=order_id, user_id=user_id
    )

    response_body = {
        "id": str(void.id),
        "order_id": str(void.order_id),
        "reason": void.reason,
        "created_at": void.created_at.isoformat(),
    }

    return_reward(db, tenant_id, user_id, order_id, void=True)
    loyalty_service.settle_sale(db, tenant_id, order)
    audit_service.log(
        db,
        action="orders.void",
        tenant_id=tenant_id,
        user_id=user_id,
        resource_type="void",
        resource_id=void.id,
        changes=response_body,
    )
    _store_response(
        db,
        tenant_id=tenant_id,
        idempotency_key=idempotency_key,
        payload=payload,
        status_code=201,
        response_body=response_body,
    )
    db.commit()
    return 201, response_body
