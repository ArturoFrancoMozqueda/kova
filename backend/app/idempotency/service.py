import hashlib
from datetime import UTC, datetime, timedelta
from uuid import UUID

from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.config import settings
from app.idempotency.models import IdempotencyKey
from app.shared.exceptions import bad_request, conflict


def _by_key(
    db: Session, *, tenant_id: UUID, key: str, for_update: bool = False
) -> IdempotencyKey | None:
    query = db.query(IdempotencyKey).filter(
        IdempotencyKey.tenant_id == tenant_id,
        IdempotencyKey.key == key,
    )
    if for_update:
        query = query.with_for_update()
    return query.first()


def get(db: Session, *, tenant_id: UUID, key: str) -> IdempotencyKey | None:
    # A completed financial effect outlives the response replay window. Hiding
    # an old row would let a caller try the same key again and collide only
    # after performing its mutation.
    return _by_key(db, tenant_id=tenant_id, key=key)


def claim(db: Session, *, tenant_id: UUID, key: str, request_hash: str) -> IdempotencyKey | None:
    """Reserve a key before side effects, or return its completed response.

    The reservation and the business mutation share one transaction. A racing
    request therefore waits for the winner and can only replay its response;
    it cannot persist a second mutation before discovering the collision.
    """
    request_hash = _branch_request_hash(db, tenant_id, request_hash)
    existing = _by_key(db, tenant_id=tenant_id, key=key, for_update=True)
    if existing is not None:
        if existing.request_hash != request_hash:
            raise bad_request(
                "Esta operación ya se registró con otros datos. Actualiza la página y revisa el "
                "resultado antes de intentar de nuevo."
            )
        if existing.response_status is None or existing.response_body is None:
            raise conflict(
                "Esta operación todavía se está procesando. Espera unos segundos y revisa el "
                "resultado."
            )
        return existing

    now = datetime.now(UTC)
    response_expires_at = now + timedelta(seconds=settings.idempotency_response_ttl_seconds)
    record = IdempotencyKey(
        tenant_id=tenant_id,
        key=key,
        request_hash=request_hash,
        response_status=None,
        response_body=None,
        created_at=now,
        expires_at=response_expires_at,
    )
    try:
        with db.begin_nested():
            db.add(record)
            db.flush()
    except IntegrityError:
        existing = _by_key(db, tenant_id=tenant_id, key=key, for_update=True)
        if existing is None:
            raise
        if existing.request_hash != request_hash:
            raise bad_request(
                "Esta operación ya se registró con otros datos. Actualiza la página y revisa el "
                "resultado antes de intentar de nuevo."
            ) from None
        if existing.response_status is None or existing.response_body is None:
            raise conflict(
                "Esta operación todavía se está procesando. Espera unos segundos y revisa el "
                "resultado."
            ) from None
        return existing
    return None


def store(
    db: Session,
    *,
    tenant_id: UUID,
    key: str,
    request_hash: str,
    response_status: int,
    response_body: dict,
) -> IdempotencyKey:
    request_hash = _branch_request_hash(db, tenant_id, request_hash)
    record = _by_key(db, tenant_id=tenant_id, key=key, for_update=True)
    if record is None:
        raise RuntimeError("Idempotency response stored without a reservation")
    if record.request_hash != request_hash:
        raise bad_request(
            "Esta operación ya se registró con otros datos. Actualiza la página y revisa el "
            "resultado antes de intentar de nuevo."
        )
    record.response_status = response_status
    record.response_body = response_body
    record.expires_at = datetime.now(UTC) + timedelta(
        seconds=settings.idempotency_response_ttl_seconds
    )
    db.flush()
    return record


def _branch_request_hash(db: Session, tenant_id: UUID, request_hash: str) -> str:
    from app.branches.scope import active_branch_id

    branch_id = active_branch_id(db, tenant_id)
    # Principal keeps the pre-migration hash so old financial replays remain valid.
    if branch_id == tenant_id:
        return request_hash
    return hashlib.sha256(f"{branch_id}:{request_hash}".encode()).hexdigest()
