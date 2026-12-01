"""The sales list shows how each sale was paid without opening it."""

from datetime import UTC, datetime, timedelta
from decimal import Decimal
from uuid import UUID, uuid4

import pytest

from app.orders import repository
from app.orders.models import Order, Payment
from app.tests.test_orders import _signup_verify_login

pytestmark = pytest.mark.usefixtures("fast_business_auth")


def _payment(tenant: UUID, order: Order, method: str, at: datetime) -> Payment:
    return Payment(
        tenant_id=tenant, order_id=order.id, method=method, amount_amount=Decimal("10.00"),
        change_due_amount=Decimal("0.00"), created_at=at,
    )


def test_order_list_reports_distinct_payment_methods_in_recorded_order(client, db):
    tenant = UUID(_signup_verify_login(client, f"pagos-{uuid4().hex}@example.com", "Cafetería")["tenant_id"])
    start = datetime(2026, 3, 1, 12, tzinfo=UTC)
    split, cash_only, unpaid = (
        Order(tenant_id=tenant, status="completed", subtotal_amount=Decimal("30.00"),
              total_amount=Decimal("30.00"), occurred_at=start + timedelta(minutes=index))
        for index in range(3)
    )
    db.add_all([split, cash_only, unpaid])
    db.flush()
    db.add_all([
        # Split bill: card first, then cash twice; cash appears once.
        _payment(tenant, split, "manual_card", start),
        _payment(tenant, split, "cash", start + timedelta(seconds=1)),
        _payment(tenant, split, "cash", start + timedelta(seconds=2)),
        _payment(tenant, cash_only, "cash", start),
    ])
    db.commit()

    response = client.get("/api/v1/orders")
    assert response.status_code == 200, response.text
    methods = {row["id"]: row["payment_methods"] for row in response.json()["items"]}
    assert methods == {
        str(split.id): ["manual_card", "cash"],
        str(cash_only.id): ["cash"],
        str(unpaid.id): [],
    }


def test_payment_methods_never_read_another_business(client, db):
    tenant = UUID(_signup_verify_login(client, f"propio-{uuid4().hex}@example.com", "Propio")["tenant_id"])
    other = UUID(_signup_verify_login(client, f"ajeno-{uuid4().hex}@example.com", "Ajeno")["tenant_id"])
    mine = Order(tenant_id=tenant, status="completed", subtotal_amount=Decimal("10.00"),
                 total_amount=Decimal("10.00"))
    theirs = Order(tenant_id=other, status="completed", subtotal_amount=Decimal("10.00"),
                   total_amount=Decimal("10.00"))
    db.add_all([mine, theirs])
    db.flush()
    at = datetime(2026, 3, 1, tzinfo=UTC)
    db.add_all([_payment(tenant, mine, "cash", at), _payment(other, theirs, "bank_transfer", at)])
    db.commit()

    assert repository.payment_methods(db, tenant_id=tenant, order_ids={mine.id, theirs.id}) == {
        mine.id: ["cash"],
    }
    assert repository.payment_methods(db, tenant_id=tenant, order_ids=set()) == {}
