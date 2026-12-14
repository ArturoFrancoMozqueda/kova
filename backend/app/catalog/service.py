import hashlib
import json
import re
import secrets
from typing import Any
from uuid import UUID

from sqlalchemy.orm import Session

from app.audit import service as audit_service
from app.catalog import repository as repo
from app.catalog.models import Category, Product
from app.catalog.schemas import CategoryCreate, CategoryUpdate, ProductCreate, ProductUpdate
from app.idempotency import service as idempotency_service
from app.inventory import lots as lot_service
from app.prep_queue import service as prep_service
from app.shared.exceptions import bad_request, not_found
from app.tenants.repository import lock_by_id

_SKU_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"


def _category_prefix(db: Session, *, tenant_id: UUID, category_id: UUID | None) -> str:
    if category_id:
        category = repo.get_category(db, tenant_id=tenant_id, category_id=category_id)
        if category and category.name:
            letters = re.sub(r"[^A-Z]", "", category.name.upper())
            if len(letters) >= 3:
                return letters[:3]
    return "PRD"


def _generate_sku(db: Session, *, tenant_id: UUID, category_id: UUID | None) -> str:
    prefix = _category_prefix(db, tenant_id=tenant_id, category_id=category_id)
    for _ in range(8):
        suffix = "".join(secrets.choice(_SKU_ALPHABET) for _ in range(5))
        candidate = f"{prefix}-{suffix}"
        if not repo.get_product_by_sku(db, tenant_id=tenant_id, sku=candidate):
            return candidate
    raise bad_request("No pudimos generar un SKU único. Escribe uno manualmente.")


def _hash_payload(payload: dict[str, Any]) -> str:
    encoded = json.dumps(payload, sort_keys=True, default=str, separators=(",", ":"))
    return hashlib.sha256(encoded.encode()).hexdigest()


def _stored_response(
    db: Session,
    *,
    tenant_id: UUID,
    idempotency_key: str,
    payload: dict[str, Any],
    response_field: str,
    resource_id: UUID | None = None,
) -> tuple[int, dict[str, Any]] | None:
    existing = idempotency_service.claim(
        db,
        tenant_id=tenant_id,
        key=idempotency_key,
        request_hash=_hash_payload(payload),
    )
    if not existing:
        return None
    response = existing.response_body or {}
    # Legacy hashes contain only the body. Validate the saved target while the
    # key is locked, preserving old legitimate replays without accepting a key
    # from another product/category or from a create request as an update.
    if (
        response_field not in response
        or (resource_id is not None and response.get("id") != str(resource_id))
        or existing.response_status != (200 if resource_id is not None else 201)
    ):
        raise bad_request(
            "Esta operación ya se usó con otro elemento del catálogo. Actualiza la página e "
            "intenta de nuevo."
        )
    return existing.response_status, response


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


def _category_body(category: Category) -> dict[str, Any]:
    return {
        "id": str(category.id),
        "tenant_id": str(category.tenant_id),
        "name": category.name,
        "description": category.description,
        "sort_order": category.sort_order,
        "is_active": category.is_active,
    }


def _product_body(product: Product) -> dict[str, Any]:
    return {
        "id": str(product.id),
        "tenant_id": str(product.tenant_id),
        "category_id": str(product.category_id) if product.category_id else None,
        "name": product.name,
        "description": product.description,
        "sku": product.sku,
        "barcode": product.barcode,
        "price_amount": str(product.price_amount),
        "cost_price": str(product.cost_price) if product.cost_price is not None else None,
        "track_inventory": product.track_inventory,
        "is_sellable": product.is_sellable,
        "stock_unit": product.stock_unit,
        "purchase_unit_label": product.purchase_unit_label,
        "purchase_unit_quantity": product.purchase_unit_quantity,
        "prep_station_id": str(product.prep_station_id) if product.prep_station_id else None,
        "track_lots": product.track_lots,
        "rotation_label": product.rotation_label,
        "rotation_days": product.rotation_days,
        "expiry_days": product.expiry_days,
        "low_stock_threshold": product.low_stock_threshold,
        "image_url": product.image_url,
        "image_position_x": product.image_position_x,
        "image_position_y": product.image_position_y,
        "image_zoom": product.image_zoom,
        "is_active": product.is_active,
    }


def _apply_units(db: Session, *, tenant_id: UUID, product: Product, body: ProductUpdate) -> None:
    fields = body.model_fields_set
    if "stock_unit" in fields and body.stock_unit != product.stock_unit:
        # Stock is a count of the base unit; switching pieces to grams would
        # silently reinterpret every recorded movement.
        if repo.product_has_inventory_movements(db, tenant_id=tenant_id, product_id=product.id):
            raise bad_request(
                "No puedes cambiar la unidad de un producto que ya tiene movimientos de inventario"
            )
        product.stock_unit = body.stock_unit
    if "is_sellable" in fields:
        product.is_sellable = bool(body.is_sellable)
    label = (
        body.purchase_unit_label
        if "purchase_unit_label" in fields
        else product.purchase_unit_label
    )
    quantity = (
        body.purchase_unit_quantity
        if "purchase_unit_quantity" in fields
        else product.purchase_unit_quantity
    )
    if (label is None) != (quantity is None):
        raise bad_request("Indica el nombre y el contenido de la unidad de compra")
    product.purchase_unit_label = label
    product.purchase_unit_quantity = quantity


def list_categories(db: Session, *, tenant_id: UUID) -> list[Category]:
    return repo.list_categories(db, tenant_id=tenant_id)


def create_category(
    db: Session,
    *,
    tenant_id: UUID,
    user_id: UUID,
    body: CategoryCreate,
    idempotency_key: str,
    commit: bool = True,
) -> tuple[int, dict[str, Any]]:
    payload = body.model_dump(mode="json")
    stored = _stored_response(
        db,
        tenant_id=tenant_id,
        idempotency_key=idempotency_key,
        payload=payload,
        response_field="sort_order",
    )
    if stored:
        return stored
    if repo.get_category_by_name(db, tenant_id=tenant_id, name=body.name):
        raise bad_request("Ya existe una categoría con ese nombre. Usa otro nombre.")
    category = repo.create_category(
        db,
        tenant_id=tenant_id,
        name=body.name,
        description=body.description,
        sort_order=body.sort_order,
    )
    response_body = _category_body(category)
    audit_service.log(
        db,
        action="catalog.category.create",
        tenant_id=tenant_id,
        user_id=user_id,
        resource_type="category",
        resource_id=category.id,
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
    if commit:
        db.commit()
    else:
        db.flush()
    return 201, response_body


def update_category(
    db: Session,
    *,
    tenant_id: UUID,
    user_id: UUID,
    category_id: UUID,
    body: CategoryUpdate,
    idempotency_key: str,
    commit: bool = True,
) -> tuple[int, dict[str, Any]]:
    payload = body.model_dump(mode="json", exclude_unset=True)
    stored = _stored_response(
        db,
        tenant_id=tenant_id,
        idempotency_key=idempotency_key,
        payload=payload,
        response_field="sort_order",
        resource_id=category_id,
    )
    if stored:
        return stored
    category = repo.get_category(db, tenant_id=tenant_id, category_id=category_id)
    if not category:
        raise not_found("No encontramos esta categoría. Actualiza el catálogo.")
    if body.name is not None and body.name != category.name:
        duplicate = repo.get_category_by_name(db, tenant_id=tenant_id, name=body.name)
        if duplicate:
            raise bad_request("Ya existe una categoría con ese nombre. Usa otro nombre.")
        category.name = body.name
    for field in ("description", "sort_order", "is_active"):
        value = getattr(body, field)
        if field in body.model_fields_set:
            setattr(category, field, value)
    db.flush()
    response_body = _category_body(category)
    audit_service.log(
        db,
        action="catalog.category.update",
        tenant_id=tenant_id,
        user_id=user_id,
        resource_type="category",
        resource_id=category.id,
        changes=payload,
    )
    _store_response(
        db,
        tenant_id=tenant_id,
        idempotency_key=idempotency_key,
        payload=payload,
        status_code=200,
        response_body=response_body,
    )
    if commit:
        db.commit()
    else:
        db.flush()
    return 200, response_body


def deactivate_category(
    db: Session,
    *,
    tenant_id: UUID,
    user_id: UUID,
    category_id: UUID,
    idempotency_key: str,
) -> tuple[int, dict[str, Any]]:
    payload = {"is_active": False}
    stored = _stored_response(
        db,
        tenant_id=tenant_id,
        idempotency_key=idempotency_key,
        payload=payload,
        response_field="sort_order",
        resource_id=category_id,
    )
    if stored:
        return stored
    category = repo.get_category(db, tenant_id=tenant_id, category_id=category_id)
    if not category:
        raise not_found("No encontramos esta categoría. Actualiza el catálogo.")
    category.is_active = False
    db.flush()
    response_body = _category_body(category)
    audit_service.log(
        db,
        action="catalog.category.deactivate",
        tenant_id=tenant_id,
        user_id=user_id,
        resource_type="category",
        resource_id=category.id,
        changes=payload,
    )
    _store_response(
        db,
        tenant_id=tenant_id,
        idempotency_key=idempotency_key,
        payload=payload,
        status_code=200,
        response_body=response_body,
    )
    db.commit()
    return 200, response_body


def list_products(db: Session, *, tenant_id: UUID) -> list[Product]:
    return repo.list_products(db, tenant_id=tenant_id)


def _ensure_category(db: Session, *, tenant_id: UUID, category_id: UUID | None) -> None:
    if not category_id:
        return
    category = repo.get_category(db, tenant_id=tenant_id, category_id=category_id)
    if not category or not category.is_active:
        raise not_found("No encontramos esta categoría. Actualiza el catálogo.")


def create_product(
    db: Session,
    *,
    tenant_id: UUID,
    user_id: UUID,
    body: ProductCreate,
    idempotency_key: str,
    commit: bool = True,
) -> tuple[int, dict[str, Any]]:
    payload = body.model_dump(mode="json")
    for field in (
        "track_lots", "rotation_label", "rotation_days", "expiry_days", "prep_station_id"
    ):
        if field not in body.model_fields_set:
            payload.pop(field, None)
    stored = _stored_response(
        db,
        tenant_id=tenant_id,
        idempotency_key=idempotency_key,
        payload=payload,
        response_field="price_amount",
    )
    if stored:
        return stored
    if body.barcode:
        lock_by_id(db, tenant_id)
    _ensure_category(db, tenant_id=tenant_id, category_id=body.category_id)
    if body.sku and repo.get_product_by_sku(db, tenant_id=tenant_id, sku=body.sku):
        raise bad_request("Ya existe un producto con ese SKU. Usa otro SKU.")
    _ensure_barcode(db, tenant_id=tenant_id, barcode=body.barcode)
    sku = body.sku
    if not sku or not sku.strip():
        sku = _generate_sku(db, tenant_id=tenant_id, category_id=body.category_id)
    if body.track_lots and not body.track_inventory:
        raise bad_request("El control por lotes requiere control de inventario")
    product = repo.create_product(
        db,
        tenant_id=tenant_id,
        category_id=body.category_id,
        name=body.name,
        description=body.description,
        sku=sku,
        barcode=body.barcode,
        price_amount=body.price_amount,
        cost_price=body.cost_price,
        track_inventory=body.track_inventory,
        low_stock_threshold=body.low_stock_threshold,
        image_position_x=body.image_position_x,
        image_position_y=body.image_position_y,
        image_zoom=body.image_zoom,
    )
    product.rotation_label = body.rotation_label
    product.rotation_days = body.rotation_days
    product.expiry_days = body.expiry_days
    product.is_sellable = body.is_sellable
    product.stock_unit = body.stock_unit
    product.purchase_unit_label = body.purchase_unit_label
    product.purchase_unit_quantity = body.purchase_unit_quantity
    prep_service.ensure_station(db, tenant_id=tenant_id, station_id=body.prep_station_id)
    product.prep_station_id = body.prep_station_id
    if body.track_lots:
        lot_service.configure(db, product, True)
    db.flush()
    response_body = _product_body(product)
    audit_service.log(
        db,
        action="catalog.product.create",
        tenant_id=tenant_id,
        user_id=user_id,
        resource_type="product",
        resource_id=product.id,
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
    if commit:
        db.commit()
    else:
        db.flush()
    return 201, response_body


def update_product(
    db: Session,
    *,
    tenant_id: UUID,
    user_id: UUID,
    product_id: UUID,
    body: ProductUpdate,
    idempotency_key: str,
    commit: bool = True,
) -> tuple[int, dict[str, Any]]:
    payload = body.model_dump(mode="json", exclude_unset=True)
    stored = _stored_response(
        db,
        tenant_id=tenant_id,
        idempotency_key=idempotency_key,
        payload=payload,
        response_field="price_amount",
        resource_id=product_id,
    )
    if stored:
        return stored
    if "barcode" in body.model_fields_set:
        lock_by_id(db, tenant_id)
    product = (
        db.query(Product).filter_by(tenant_id=tenant_id, id=product_id).with_for_update().first()
    )
    if not product:
        raise not_found("No encontramos este producto. Actualiza el catálogo e intenta de nuevo.")
    if "category_id" in body.model_fields_set:
        _ensure_category(db, tenant_id=tenant_id, category_id=body.category_id)
        product.category_id = body.category_id
    if body.sku is not None and body.sku != product.sku:
        duplicate = repo.get_product_by_sku(db, tenant_id=tenant_id, sku=body.sku)
        if duplicate:
            raise bad_request("Ya existe un producto con ese SKU. Usa otro SKU.")
        product.sku = body.sku
    if "barcode" in body.model_fields_set:
        _ensure_barcode(db, tenant_id=tenant_id, barcode=body.barcode, product_id=product.id)
        product.barcode = body.barcode
    desired_lots = body.track_lots if "track_lots" in body.model_fields_set else product.track_lots
    desired_inventory = (
        body.track_inventory
        if "track_inventory" in body.model_fields_set
        else product.track_inventory
    )
    if desired_lots and not desired_inventory:
        raise bad_request("Desactiva lotes antes de desactivar el inventario")
    if desired_inventory and not product.track_inventory:
        from app.recipes.service import has_active_recipe

        if has_active_recipe(db, tenant_id=tenant_id, product_id=product.id):
            raise bad_request(
                "Este producto descuenta sus insumos al venderse. Quita su receta antes de "
                "controlar existencias propias."
            )
    _apply_units(db, tenant_id=tenant_id, product=product, body=body)
    if "prep_station_id" in body.model_fields_set:
        prep_service.ensure_station(db, tenant_id=tenant_id, station_id=body.prep_station_id)
        product.prep_station_id = body.prep_station_id
    # Configuration is atomic with activation/backfill across every branch.
    for field in ("rotation_label", "rotation_days", "expiry_days"):
        if field in body.model_fields_set:
            setattr(product, field, getattr(body, field))
    if desired_inventory:
        product.track_inventory = True
    lot_service.configure(db, product, bool(desired_lots))
    for field in (
        "name",
        "description",
        "price_amount",
        "cost_price",
        "track_inventory",
        "low_stock_threshold",
        "image_position_x",
        "image_position_y",
        "image_zoom",
        "is_active",
    ):
        if field in body.model_fields_set:
            setattr(product, field, getattr(body, field))
    db.flush()
    response_body = _product_body(product)
    audit_service.log(
        db,
        action="catalog.product.update",
        tenant_id=tenant_id,
        user_id=user_id,
        resource_type="product",
        resource_id=product.id,
        changes=payload,
    )
    _store_response(
        db,
        tenant_id=tenant_id,
        idempotency_key=idempotency_key,
        payload=payload,
        status_code=200,
        response_body=response_body,
    )
    if commit:
        db.commit()
    else:
        db.flush()
    return 200, response_body


def deactivate_product(
    db: Session,
    *,
    tenant_id: UUID,
    user_id: UUID,
    product_id: UUID,
    idempotency_key: str,
) -> tuple[int, dict[str, Any]]:
    payload = {"is_active": False}
    stored = _stored_response(
        db,
        tenant_id=tenant_id,
        idempotency_key=idempotency_key,
        payload=payload,
        response_field="price_amount",
        resource_id=product_id,
    )
    if stored:
        return stored
    product = repo.get_product(db, tenant_id=tenant_id, product_id=product_id)
    if not product:
        raise not_found("No encontramos este producto. Actualiza el catálogo e intenta de nuevo.")
    product.is_active = False
    db.flush()
    response_body = _product_body(product)
    audit_service.log(
        db,
        action="catalog.product.deactivate",
        tenant_id=tenant_id,
        user_id=user_id,
        resource_type="product",
        resource_id=product.id,
        changes=payload,
    )
    _store_response(
        db,
        tenant_id=tenant_id,
        idempotency_key=idempotency_key,
        payload=payload,
        status_code=200,
        response_body=response_body,
    )
    db.commit()
    return 200, response_body


def _ensure_barcode(
    db: Session, *, tenant_id: UUID, barcode: str | None, product_id: UUID | None = None
) -> None:
    if not barcode:
        return
    query = db.query(Product).filter(Product.tenant_id == tenant_id, Product.barcode == barcode)
    if product_id:
        query = query.filter(Product.id != product_id)
    if query.first():
        raise bad_request("El código de barras ya está asignado a otro producto")
