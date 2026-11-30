"""Quick-switch relations are private and a downgrade ends every PIN session."""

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


def test_quick_switch_round_trips_and_downgrade_revokes_pin_sessions():
    with _temporary_database() as (url, engine):
        _run_alembic(url, "0119_dining_tabs")
        tenant, user, membership = uuid4(), uuid4(), uuid4()
        with engine.begin() as conn:
            conn.execute(text("INSERT INTO tenants(id,name,slug) VALUES(:id,'Cafe',:slug)"),
                         {"id": tenant, "slug": str(tenant)})
            conn.execute(text(
                "INSERT INTO users(id,email,hashed_password,is_email_verified,is_active,"
                "created_at,updated_at) VALUES(:id,:email,'x',true,true,now(),now())"),
                {"id": user, "email": f"{user}@example.com"})
            conn.execute(text(
                "INSERT INTO memberships(id,tenant_id,user_id,role,is_active,created_at) "
                "VALUES(:id,:tenant,:user,'cashier',true,now())"),
                {"id": membership, "tenant": tenant, "user": user})

        _run_alembic(url, "0120_quick_cashier_pin")
        _run_provision(url)
        device = uuid4()
        with engine.begin() as conn:
            for name in ("pos_devices", "staff_pins"):
                assert conn.scalar(text(
                    "SELECT relforcerowsecurity FROM pg_class WHERE relname=:t"), {"t": name})
            assert not conn.scalar(text(
                "SELECT has_table_privilege('kova_app','pos_devices','DELETE')"))
            assert not conn.scalar(text(
                "SELECT has_column_privilege('kova_app','pos_devices','token_hash','UPDATE')"))
            assert not conn.scalar(text(
                "SELECT has_column_privilege('kova_app','staff_pins','membership_id','UPDATE')"))
            conn.execute(text(
                "INSERT INTO pos_devices(id,tenant_id,name,token_hash,enabled_by_user_id) "
                "VALUES(:id,:tenant,'Caja',:hash,:user)"),
                {"id": device, "tenant": tenant, "hash": "a" * 64, "user": user})
            conn.execute(text(
                "INSERT INTO sessions(id,user_id,tenant_id,refresh_token_hash,created_at,"
                "expires_at,auth_method,pos_device_id) VALUES(:id,:user,:tenant,:hash,now(),"
                "now() + interval '1 hour','pin',:device)"),
                {"id": uuid4(), "user": user, "tenant": tenant, "hash": "b" * 64,
                 "device": device})
        # A PIN session always names its device.
        with pytest.raises(DBAPIError) as invalid, engine.begin() as conn:
            conn.execute(text(
                "INSERT INTO sessions(id,user_id,tenant_id,refresh_token_hash,created_at,"
                "expires_at,auth_method) VALUES(:id,:user,:tenant,:hash,now(),now(),'pin')"),
                {"id": uuid4(), "user": user, "tenant": tenant, "hash": "c" * 64})
        assert invalid.value.orig.sqlstate == "23514"

        down = _migrate(url.render_as_string(hide_password=False), "downgrade", "0119_dining_tabs")
        assert down.returncode == 0, down.stderr
        with engine.begin() as conn:
            assert conn.scalar(text(
                "SELECT count(*) FROM sessions WHERE revoked_at IS NULL")) == 0
        _run_alembic(url, "0120_quick_cashier_pin")
