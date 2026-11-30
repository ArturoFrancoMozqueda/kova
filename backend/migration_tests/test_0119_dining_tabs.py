"""Table and tab relations are private, constrained and protect tabs on downgrade."""

from uuid import uuid4

import pytest
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError

from migration_tests.test_0065_tenant_hardening import (
    _run_alembic,
    _run_provision,
    _temporary_database,
)
from migration_tests.test_0068_branches import _migrate

_TABLES = ("dining_tables", "open_tabs", "open_tab_items", "tab_prep_tickets")


def _tab(conn, tenant, table, user, status="open", **extra):
    columns = {"id": uuid4(), "tenant_id": tenant, "branch_id": tenant, "table_id": table,
               "status": status, "opened_by_user_id": user, **extra}
    conn.execute(text(
        f"INSERT INTO open_tabs({','.join(columns)}) VALUES({','.join(':' + k for k in columns)})"
    ), columns)
    return columns["id"]


def test_dining_tabs_round_trip_and_refuse_losing_tabs():
    with _temporary_database() as (url, engine):
        _run_alembic(url, "0118_movement_unit_cost")
        tenant, user = uuid4(), uuid4()
        with engine.begin() as conn:
            conn.execute(text("INSERT INTO tenants(id,name,slug) VALUES(:id,'Cafe',:slug)"),
                         {"id": tenant, "slug": str(tenant)})

        _run_alembic(url, "0119_dining_tabs")
        _run_provision(url)
        table = uuid4()
        with engine.begin() as conn:
            conn.execute(text("INSERT INTO dining_tables(id,tenant_id,branch_id,name) "
                              "VALUES(:id,:tenant,:tenant,'Mesa 1')"),
                         {"id": table, "tenant": tenant})
            for name in _TABLES:
                assert conn.scalar(text(
                    "SELECT relforcerowsecurity FROM pg_class WHERE relname=:t"), {"t": name})
                assert not conn.scalar(text(
                    "SELECT has_table_privilege('kova_app',:t,'DELETE')"), {"t": name})
            for name, column in (("open_tab_items", "unit_price_amount"),
                                 ("open_tab_items", "quantity"), ("open_tabs", "tenant_id")):
                assert not conn.scalar(text(
                    "SELECT has_column_privilege('kova_app',:t,:c,'UPDATE')"),
                    {"t": name, "c": column})
            _tab(conn, tenant, table, user)

        # One open tab per table; active names are unique whatever the case.
        for statement, params in (
            ("INSERT INTO open_tabs(id,tenant_id,branch_id,table_id,opened_by_user_id) "
             "VALUES(:id,:tenant,:tenant,:table,:user)",
             {"id": uuid4(), "tenant": tenant, "table": table, "user": user}),
            ("INSERT INTO dining_tables(id,tenant_id,branch_id,name) "
             "VALUES(:id,:tenant,:tenant,'MESA 1')", {"id": uuid4(), "tenant": tenant}),
        ):
            with pytest.raises(DBAPIError) as duplicate, engine.begin() as conn:
                conn.execute(text(statement), params)
            assert duplicate.value.orig.sqlstate == "23505"
        # A paid tab names its sale; a cancelled one says why.
        for extra in ({"status": "paid", "closed_at": "2026-11-28T12:00:00Z"},
                      {"status": "cancelled", "closed_at": "2026-11-28T12:00:00Z"}):
            with pytest.raises(DBAPIError) as invalid, engine.begin() as conn:
                _tab(conn, tenant, table, user, **extra)
            assert invalid.value.orig.sqlstate == "23514"

        with engine.begin() as conn:
            conn.execute(text("DELETE FROM open_tabs"))
        down = _migrate(url.render_as_string(hide_password=False), "downgrade",
                        "0118_movement_unit_cost")
        assert down.returncode == 0, down.stderr
        _run_alembic(url, "0119_dining_tabs")
        with engine.begin() as conn:
            conn.execute(text("INSERT INTO dining_tables(id,tenant_id,branch_id,name) "
                              "VALUES(:id,:tenant,:tenant,'Mesa 1')"),
                         {"id": table, "tenant": tenant})
            _tab(conn, tenant, table, user)
        refused = _migrate(url.render_as_string(hide_password=False), "downgrade",
                           "0118_movement_unit_cost")
        assert refused.returncode != 0
        assert "Cannot downgrade recorded table tabs" in refused.stderr
