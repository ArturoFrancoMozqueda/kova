"""Tables with open tabs: order in rounds, send to preparation, charge once (ADR-047)."""

from decimal import Decimal
from uuid import UUID, uuid4

import pytest
from sqlalchemy.orm import Session

from app.audit.models import AuditLog
from app.dining.models import OpenTab, OpenTabItem, TabPrepTicket
from app.orders.models import Order, OrderItem, Payment
from app.tests.test_customer_order_deposits import _as_role, _owner
from app.tests.test_prep_queue import _move, _product, _queue, _station

pytestmark = pytest.mark.usefixtures("fast_business_auth")


def _table(client, name: str) -> dict:
    response = client.post("/api/v1/dining-tables", json={"name": name})
    assert response.status_code == 201, response.text
    return response.json()


def _open(client, table: dict) -> dict:
    response = client.post("/api/v1/open-tabs", json={"table_id": table["id"]})
    assert response.status_code == 200, response.text
    return response.json()


def _add(client, tab: dict, *lines, key: str | None = None, expect: int = 201):
    items = []
    for line in lines:
        product, quantity, *rest = line
        item = {"product_id": product["id"], "quantity": quantity}
        if rest:
            item["modifier_option_ids"] = rest[0]
        items.append(item)
    response = client.post(f"/api/v1/open-tabs/{tab['id']}/items",
                           json={"version": tab["version"], "items": items},
                           headers={"Idempotency-Key": key or str(uuid4())})
    assert response.status_code == expect, response.text
    return response.json()


def _send(client, tab: dict) -> dict:
    response = client.post(f"/api/v1/open-tabs/{tab['id']}/send", json={"version": tab["version"]})
    assert response.status_code == 200, response.text
    return response.json()


def _checkout(client, tab: dict, payments: list[dict], *, key: str | None = None, **extra):
    return client.post(f"/api/v1/open-tabs/{tab['id']}/checkout",
                       json={"version": tab["version"], "payments": payments, **extra},
                       headers={"Idempotency-Key": key or str(uuid4())})


def _shot_option(client, product: dict) -> str:
    group = client.post("/api/v1/catalog/modifier-groups", json={"name": "Extras"},
                        headers={"Idempotency-Key": str(uuid4())}).json()
    option = client.post(f"/api/v1/catalog/modifier-groups/{group['id']}/options",
                         json={"name": "Shot extra", "price_delta": "10.00"},
                         headers={"Idempotency-Key": str(uuid4())}).json()
    assigned = client.put(
        f"/api/v1/catalog/products/{product['id']}/modifier-groups",
        json={"assignments": [{"modifier_group_id": group["id"], "sort_order": 0}]},
        headers={"Idempotency-Key": str(uuid4())},
    )
    assert assigned.status_code == 200, assigned.text
    return option["id"]


def _stock(client, product: dict, delta: int) -> None:
    response = client.post(f"/api/v1/inventory/products/{product['id']}/adjustments",
                           headers={"Idempotency-Key": str(uuid4())},
                           json={"quantity_delta": delta, "reason": "Conteo de apertura"})
    assert response.status_code in (200, 201), response.text


def _sell(client, product: dict, quantity: int):
    total = float(product["price_amount"]) * quantity
    return client.post("/api/v1/orders", headers={"Idempotency-Key": str(uuid4())}, json={
        "items": [{"product_id": product["id"], "quantity": quantity}],
        "payments": [{"method": "bank_transfer", "amount": f"{total:.2f}"}],
    })


def test_a_table_orders_in_rounds_and_pays_once_split_by_person(client, db: Session) -> None:
    _owner(client, db, "mesa")
    bar, kitchen = _station(client, "Barra"), _station(client, "Cocina")
    latte = _product(client, "Latte", "55.00", bar)
    shot = _shot_option(client, latte)
    toast = _product(client, "Pan tostado", "40.00", kitchen)
    water = _product(client, "Agua", "20.00")
    terraza = _table(client, "Terraza 2")

    tab = _open(client, terraza)
    assert _open(client, terraza)["id"] == tab["id"]  # a second waiter lands on the same tab
    tab = _add(client, tab, (latte, 2, [shot]), (toast, 1), (water, 1))
    assert tab["total_amount"] == "190.00"  # 2 × 65 + 40 + 20
    assert tab["unsent_count"] == 3
    latte_line = next(item for item in tab["items"] if item["product_name"] == "Latte")
    assert latte_line["unit_price_amount"] == "65.00"
    assert latte_line["modifiers"][0]["modifier_option_name"] == "Shot extra"

    tab = _send(client, tab)
    assert tab["unsent_count"] == 0 and tab["preparing_count"] == 2
    cards = [card for card in _queue(client)["cards"] if card["kind"] == "tab"]
    assert sorted((card["station_id"], card["round_number"]) for card in cards) == sorted(
        [(bar["id"], 1), (kitchen["id"], 1)])
    bar_card = next(card for card in cards if card["station_id"] == bar["id"])
    assert bar_card["table_name"] == "Terraza 2"
    assert bar_card["items"] == [
        {"product_name": "Latte", "quantity": 2, "modifiers": ["Shot extra"], "note": None}]
    assert _move(client, bar_card, "preparing").status_code == 200

    tab = _add(client, tab, (latte, 1))  # second round
    tab = _send(client, tab)
    rounds = sorted(card["round_number"] for card in _queue(client)["cards"]
                    if card["kind"] == "tab" and card["station_id"] == bar["id"])
    assert rounds == [1, 2]
    numbers = {card["number"] for card in _queue(client)["cards"] if card["kind"] == "tab"}
    assert len(numbers) == 2  # each round gets its own short number

    # Two friends: person 1 had the lattes and the water, person 2 the toast and one latte.
    by_name = {item["product_name"]: item for item in tab["items"]}
    lattes = [item for item in tab["items"] if item["product_name"] == "Latte"]
    groups = [
        {"item_id": lattes[0]["id"], "split_group": 1, "quantity": 2},
        {"item_id": lattes[1]["id"], "split_group": 2, "quantity": 1},
        {"item_id": by_name["Pan tostado"]["id"], "split_group": 2, "quantity": 1},
        {"item_id": by_name["Agua"]["id"], "split_group": 1, "quantity": 1},
    ]
    stale = _checkout(client, {**tab, "version": tab["version"] - 1},
                      [{"method": "bank_transfer", "amount": "245.00"}])
    assert stale.status_code == 409
    key = str(uuid4())
    payments = [{"method": "bank_transfer", "amount": "150.00", "split_group": 1},
                {"method": "manual_card", "amount": "95.00", "split_group": 2}]
    paid = _checkout(client, tab, payments, key=key, item_groups=groups)
    assert paid.status_code == 201, paid.text
    sale = paid.json()["sale_order"]
    assert paid.json()["tab"]["status"] == "paid" and sale["total_amount"] == "245.00"
    assert sorted((item["split_group"], Decimal(item["line_total_amount"]))
                  for item in sale["items"]) == [
        (1, Decimal("20.00")), (1, Decimal("130.00")), (2, Decimal("40.00")),
        (2, Decimal("55.00"))]
    replay = _checkout(client, tab, payments, key=key, item_groups=groups)
    assert replay.status_code == 201 and replay.json()["sale_order"]["id"] == sale["id"]
    assert db.query(Order).filter(Order.id == UUID(sale["id"])).count() == 1
    assert db.query(Payment).filter(Payment.order_id == UUID(sale["id"])).count() == 2

    floor = client.get("/api/v1/dining-floor").json()
    assert floor["tables"] == [{"id": terraza["id"], "name": "Terraza 2", "position": 0,
                                "tab": None}]
    receipt = client.get(f"/api/v1/orders/{sale['id']}/receipt")
    assert receipt.status_code == 200
    assert db.query(AuditLog).filter(AuditLog.action == "dining.tab.checkout").count() == 1


def test_adding_items_is_idempotent_and_refuses_a_changed_tab(client, db: Session) -> None:
    _owner(client, db, "reintento")
    latte = _product(client, "Latte", "55.00")
    tab = _open(client, _table(client, "Mesa 1"))
    key = str(uuid4())
    first = _add(client, tab, (latte, 1), key=key)
    again = _add(client, tab, (latte, 1), key=key)  # a retry after a lost response
    assert again["version"] == first["version"]
    assert db.query(OpenTabItem).count() == 1
    stale = client.post(f"/api/v1/open-tabs/{tab['id']}/items",
                        json={"version": tab["version"], "items": [
                            {"product_id": latte["id"], "quantity": 1}]},
                        headers={"Idempotency-Key": str(uuid4())})
    assert stale.status_code == 409
    assert client.post(f"/api/v1/open-tabs/{tab['id']}/send",
                       json={"version": first["version"]}).status_code == 200
    nothing = client.post(f"/api/v1/open-tabs/{tab['id']}/send",
                          json={"version": first["version"] + 1})
    assert nothing.status_code == 400  # no new items to send


def test_pieces_served_to_a_table_are_held_from_the_counter(client, db: Session) -> None:
    _owner(client, db, "concha")
    concha = _product(client, "Concha", "18.00", track_inventory=True)
    _stock(client, concha, 3)
    tab = _open(client, _table(client, "Mesa 4"))
    tab = _add(client, tab, (concha, 2))
    assert _add(client, tab, (concha, 2), expect=422)["detail"]["code"] == "OUT_OF_STOCK"

    counter = _sell(client, concha, 2)
    assert counter.status_code == 422, counter.text  # only one piece is free
    assert _sell(client, concha, 1).status_code == 201

    paid = _checkout(client, tab, [{"method": "bank_transfer", "amount": "36.00"}])
    assert paid.status_code == 201, paid.text
    stock = next(row for row in client.get("/api/v1/inventory/stock").json()
                 if row["product_id"] == concha["id"])
    assert stock["stock_on_hand"] == 0


def test_removing_sent_items_and_cancelling_need_a_manager(client, db: Session) -> None:
    tenant_id, email = _owner(client, db, "gerente")
    bar = _station(client, "Barra")
    latte = _product(client, "Latte", "55.00", bar)
    cookie = _product(client, "Galleta", "20.00")
    mesa = _table(client, "Mesa 7")
    _as_role(client, db, tenant_id, email, "cashier")
    assert client.post("/api/v1/dining-tables", json={"name": "Mesa 8"}).status_code == 403

    tab = _add(client, _open(client, mesa), (latte, 1), (cookie, 1))
    cookie_item = next(item for item in tab["items"] if item["product_name"] == "Galleta")
    tab = _send(client, tab)
    latte_item = next(item for item in tab["items"] if item["product_name"] == "Latte")

    denied = client.post(f"/api/v1/open-tabs/{tab['id']}/items/{latte_item['id']}/remove",
                         json={"version": tab["version"], "reason": "Se equivocó"})
    assert denied.status_code == 403
    cancel_denied = client.post(f"/api/v1/open-tabs/{tab['id']}/cancel",
                                json={"version": tab["version"], "reason": "Se fueron"})
    assert cancel_denied.status_code == 403

    _as_role(client, db, tenant_id, email, "manager")
    no_reason = client.post(f"/api/v1/open-tabs/{tab['id']}/items/{latte_item['id']}/remove",
                            json={"version": tab["version"]})
    assert no_reason.status_code == 400
    removed = client.post(f"/api/v1/open-tabs/{tab['id']}/items/{latte_item['id']}/remove",
                          json={"version": tab["version"], "reason": "Se equivocó de bebida"})
    assert removed.status_code == 200, removed.text
    tab = removed.json()
    assert [item["product_name"] for item in tab["items"]] == ["Galleta"]
    ticket = db.query(TabPrepTicket).one()
    db.refresh(ticket)
    assert ticket.status == "cancelled"  # nothing left for the bar in that round
    assert [card for card in _queue(client)["cards"] if card["kind"] == "tab"] == []
    assert db.query(AuditLog).filter(AuditLog.action == "dining.tab.remove_sent_item").count() == 1

    cancelled = client.post(f"/api/v1/open-tabs/{tab['id']}/cancel",
                            json={"version": tab["version"], "reason": "Se fueron sin consumir"})
    assert cancelled.status_code == 200, cancelled.text
    assert cancelled.json()["status"] == "cancelled"
    assert cookie_item["id"] in {item["id"] for item in cancelled.json()["items"]}
    assert client.get("/api/v1/dining-floor").json()["tables"][0]["tab"] is None


def test_cashier_removes_an_unsent_item_and_cancels_an_empty_tab(client, db: Session) -> None:
    tenant_id, email = _owner(client, db, "vacia")
    cookie = _product(client, "Galleta", "20.00")
    mesa = _table(client, "Barra 1")
    _as_role(client, db, tenant_id, email, "cashier")
    tab = _add(client, _open(client, mesa), (cookie, 1))
    item = tab["items"][0]
    tab = client.post(f"/api/v1/open-tabs/{tab['id']}/items/{item['id']}/remove",
                      json={"version": tab["version"]}).json()
    assert tab["items"] == []
    cancelled = client.post(f"/api/v1/open-tabs/{tab['id']}/cancel",
                            json={"version": tab["version"]})
    assert cancelled.status_code == 200, cancelled.text
    assert db.get(OpenTab, UUID(tab["id"])).cancel_reason == "Mesa sin consumo"


def test_moving_a_tab_and_retiring_tables(client, db: Session) -> None:
    _owner(client, db, "mover")
    cookie = _product(client, "Galleta", "20.00")
    one, two, three = _table(client, "Mesa 1"), _table(client, "Mesa 2"), _table(client, "Mesa 3")
    assert client.post("/api/v1/dining-tables", json={"name": "mesa 1"}).status_code == 409
    tab = _add(client, _open(client, one), (cookie, 1))
    _open(client, three)
    busy = client.post(f"/api/v1/open-tabs/{tab['id']}/move",
                       json={"version": tab["version"], "table_id": three["id"]})
    assert busy.status_code == 409
    moved = client.post(f"/api/v1/open-tabs/{tab['id']}/move",
                        json={"version": tab["version"], "table_id": two["id"]})
    assert moved.status_code == 200, moved.text
    assert moved.json()["table_name"] == "Mesa 2"
    retire = client.patch(f"/api/v1/dining-tables/{two['id']}", json={"is_active": False})
    assert retire.status_code == 409  # its tab is still open
    assert client.patch(f"/api/v1/dining-tables/{one['id']}",
                        json={"is_active": False}).status_code == 200
    names = [table["name"] for table in client.get("/api/v1/dining-floor").json()["tables"]]
    assert names == ["Mesa 2", "Mesa 3"]


def test_cash_needs_an_open_shift_and_voiding_clears_the_queue(client, db: Session) -> None:
    _owner(client, db, "efectivo")
    latte = _product(client, "Latte", "55.00", _station(client, "Barra"))
    tab = _add(client, _open(client, _table(client, "Mesa 9")), (latte, 1))
    cash = [{"method": "cash", "amount": "55.00", "amount_tendered": "100.00"}]
    assert _checkout(client, tab, cash).status_code == 400
    assert db.query(OpenTab).one().status == "open"  # nothing was recorded

    shift = client.post("/api/v1/shifts", headers={"Idempotency-Key": str(uuid4())},
                        json={"opening_cash_amount": "100.00"})
    assert shift.status_code == 201, shift.text
    paid = _checkout(client, tab, cash)  # unsent items go to preparation with the payment
    assert paid.status_code == 201, paid.text
    sale = paid.json()["sale_order"]
    assert sale["payments"][0]["change_due_amount"] == "45.00"
    assert [card["kind"] for card in _queue(client)["cards"]] == ["tab"]
    assert db.query(OrderItem).filter(OrderItem.order_id == UUID(sale["id"])).count() == 1

    voided = client.post(f"/api/v1/orders/{sale['id']}/void", json={"reason": "operator_error"},
                         headers={"Idempotency-Key": str(uuid4())})
    assert voided.status_code == 201, voided.text
    assert _queue(client)["cards"] == []


def test_another_business_cannot_see_or_use_a_tab(client, db: Session) -> None:
    _owner(client, db, "propia")
    cookie = _product(client, "Galleta", "20.00")
    mesa = _table(client, "Mesa 1")
    tab = _add(client, _open(client, mesa), (cookie, 1))

    client.post("/api/v1/auth/logout")
    client.cookies.clear()
    _owner(client, db, "ajena")
    assert client.get(f"/api/v1/open-tabs/{tab['id']}").status_code == 404
    assert client.post("/api/v1/open-tabs", json={"table_id": mesa["id"]}).status_code == 404
    assert _checkout(client, tab, [{"method": "bank_transfer", "amount": "20.00"}]).status_code \
        == 404
    assert client.get("/api/v1/dining-floor").json()["tables"] == []
