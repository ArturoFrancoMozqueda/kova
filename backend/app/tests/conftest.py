import os

# Force dev mode before any app module is imported so Settings() picks it up.
os.environ["APP_ENV"] = "local"
os.environ["INTERNAL_ADMIN_EMAILS"] = ""
os.environ["INTERNAL_OPS_MFA_ROOT_KEY"] = "test-only-kova-ops-mfa-root-key-32-bytes-minimum"
os.environ["INTERNAL_OPS_MFA_ENROLLMENT_KEY"] = (
    "test-only-kova-ops-enrollment-key-32-bytes-minimum"
)

import subprocess

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import NullPool

# Import all models so Base.metadata is fully populated before migrations check
import app.account_lifecycle.models  # noqa: F401
import app.audit.models  # noqa: F401
import app.auth.models  # noqa: F401
import app.billing.models  # noqa: F401
import app.branches.models  # noqa: F401
import app.branches.transfers  # noqa: F401
import app.business_settings.models  # noqa: F401
import app.catalog.models  # noqa: F401
import app.cfdi.models  # noqa: F401
import app.coupons.models  # noqa: F401
import app.customer_orders.models  # noqa: F401
import app.customers.models  # noqa: F401
import app.dining.models  # noqa: F401
import app.employees.models  # noqa: F401
import app.expenses.models  # noqa: F401
import app.idempotency.models  # noqa: F401
import app.integrations.models  # noqa: F401
import app.inventory  # noqa: F401
import app.modifiers.models  # noqa: F401
import app.onboarding.models  # noqa: F401
import app.ops.models  # noqa: F401
import app.orders.models  # noqa: F401
import app.prep_queue.models  # noqa: F401
import app.purchasing.models  # noqa: F401
import app.quick_switch.models  # noqa: F401
import app.rbac.models  # noqa: F401
import app.recipes.models  # noqa: F401
import app.reports  # noqa: F401
import app.shifts.models  # noqa: F401
import app.telemetry.models  # noqa: F401
import app.tenants.models  # noqa: F401
from app.config import settings
from app.db import get_db, get_privileged_db
from app.main import app as fastapi_app
from testing_roles import KOVA_APP_TEST_PASSWORD, provision_test_runtime_role

_engine = create_engine(settings.database_url, pool_pre_ping=True)
_TestSession = sessionmaker(bind=_engine, autoflush=False, autocommit=False)


@pytest.fixture
def fast_business_auth(monkeypatch, request):
    """Opt-in password cost reduction, with real hashing and real auth routes.

    Only business modules request this fixture. Auth/security suites retain
    production cost and the timing-equalization hash. Monkeypatch restores both
    after every test; sessions, CSRF, permissions and RLS are untouched.
    """
    from app.auth import service

    protected = ("test_auth", "test_security", "test_csrf", "test_hardening",
                 "test_rate_limit", "test_ops_auth", "test_ops_mfa")
    if request.path.name.startswith(protected):
        raise RuntimeError("auth/security tests must use production bcrypt cost")
    monkeypatch.setattr(service, "_BCRYPT_ROUNDS", 4)
    monkeypatch.setattr(service, "_DUMMY_PASSWORD_HASH",
                        service.hash_password("timing-equalizer-not-a-real-password"))


def _install_auto_csrf(test_client: TestClient) -> TestClient:
    """Echo the CSRF cookie for normal test clients."""
    if getattr(test_client, "_auto_csrf_installed", False):
        return test_client

    original_request = test_client.request
    unsafe_methods = {"POST", "PUT", "PATCH", "DELETE"}

    def request_with_csrf(method, url, **kwargs):
        if not getattr(test_client, "_disable_auto_csrf", False):
            if method.upper() in unsafe_methods:
                headers = dict(kwargs.get("headers") or {})
                token = test_client.cookies.get("csrf_token")
                if token and not any(k.lower() == "x-csrf-token" for k in headers):
                    headers["x-csrf-token"] = token
                # See the `client` fixture: browsers always send Origin on
                # state-changing requests, and public endpoints now check it.
                if not any(k.lower() == "origin" for k in headers):
                    headers["origin"] = settings.frontend_url
                kwargs["headers"] = headers
        return original_request(method, url, **kwargs)

    test_client.request = request_with_csrf  # type: ignore[method-assign]
    test_client._auto_csrf_installed = True
    return test_client


@pytest.fixture(scope="session", autouse=True)
def apply_migrations():
    subprocess.run(["alembic", "upgrade", "head"], check=True, cwd=".")


# Dev/CI-only password for the least-privilege role used by the RLS test. The
# real password is injected via secret in staging/prod (see provision_app_role.sql).
_KOVA_APP_PASSWORD = KOVA_APP_TEST_PASSWORD


def _provision_kova_app() -> None:
    """Create/refresh the non-owner `kova_app` role and its grants against the
    test database, mirroring backend/scripts/provision_app_role.sql. Kept as
    inline SQL here because the .sql file uses psql meta-commands (\\if, \\set)
    that a raw driver can't run."""
    db_name = make_url(settings.database_url).database
    if not os.environ.get("PYTEST_XDIST_WORKER"):
        provision_test_runtime_role(settings.database_url)
    with _engine.begin() as conn:
        conn.execute(text(f'GRANT CONNECT ON DATABASE "{db_name}" TO kova_app'))
        conn.execute(text("GRANT USAGE ON SCHEMA public,extensions,assistant_control TO kova_app"))
        conn.execute(text("GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA assistant_control TO kova_app"))
        conn.execute(text("REVOKE ALL ON ALL TABLES IN SCHEMA public FROM kova_app"))
        conn.execute(text("REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM kova_app"))
        conn.execute(text("GRANT SELECT, INSERT ON branches TO kova_app"))
        conn.execute(text("GRANT UPDATE (name, address) ON branches TO kova_app"))
        grants = {
            "SELECT, INSERT, UPDATE, DELETE": (
                "expenses product_image_files tenant_logo_files assistant_records assistant_chunks"
            ),
            "SELECT, INSERT, DELETE": (
                "public_catalog_items "
                "customer_order_item_modifiers customer_order_items "
                "product_modifier_groups inventory_lot_reservations "
                "modifier_option_consumptions"
            ),
            "SELECT, INSERT, UPDATE": (
                "billing_checkout_attempts "
                "crm_opportunities "
                "customer_contact_consents public_catalogs "
                "drawer_devices drawer_commands account_deletion_requests categories customer_orders customers idempotency_keys "
                "inventory_reservations membership_invitations modifier_groups "
                "modifier_options orders products shifts subscriptions "
                "tenant_business_profiles tenant_onboarding_state tenant_receipt_settings"
            ),
            "SELECT, UPDATE": (
                "memberships sessions"
            ),
            "SELECT, INSERT": (
                "refund_payments recipes recipe_lines production_batches "
                "customer_order_deposits customer_order_settings "
                "prep_stations prep_daily_numbers prep_tickets coupons coupon_redemptions "
                "dining_tables open_tabs open_tab_items tab_prep_tickets pos_devices "
                "table_reservations table_reservation_history "
                "loyalty_appearances booking_pages booking_services booking_service_resources booking_availability public_bookings booking_history "
                "public_catalog_links "
                "service_cases service_case_events "
                "appointment_resources appointments appointment_sales appointment_history appointment_reminders loyalty_policy_revisions loyalty_entries "
                "loyalty_reward_revisions loyalty_reward_redemptions "
                "loyalty_enrollment_policies loyalty_members "
                "crm_catalog_requests crm_followup_policies crm_followup_tasks "
                "messaging_conversations messaging_messages messaging_channel_events "
                "messaging_app_contacts messaging_webhook_batches messaging_reservation_notices "
                "automation_rules automation_runs business_events "
                "reconciliation_import_batches settlement_entries reconciliation_matches "
                "customer_quotes customer_quote_items "
                "inventory_lots inventory_lot_allocations cash_movements inventory_movements inventory_transfers suppliers purchase_orders "
                "purchase_order_items fiscal_issuer_profiles invoice_requests "
                "cfdi_connections cfdi_documents cfdi_enrollments "
                "order_item_modifiers order_items payments "
                "refund_items refunds voids order_fiscal_snapshots "
                "order_item_fiscal_snapshots order_item_tax_snapshots "
                "fiscal_global_draft_batches fiscal_global_draft_orders "
                "fiscal_individual_invoice_events fiscal_global_draft_adjustments"
            ),
            "INSERT": ("audit_logs telemetry_events"),
        }
        for privileges, table_names in grants.items():
            conn.execute(
                text(
                    f"GRANT {privileges} ON TABLE "
                    + ", ".join(table_names.split())
                    + " TO kova_app"
                )
            )
        conn.execute(
            text("GRANT SELECT, INSERT, UPDATE ON fiscal_global_draft_settings TO kova_app")
        )
        conn.execute(text("GRANT DELETE ON booking_service_resources TO kova_app"))
        conn.execute(text("GRANT UPDATE(color,use_business_logo,version) ON loyalty_appearances TO kova_app"))
        conn.execute(text("GRANT UPDATE(mode,enabled,version,link_version,horizon_days,notice_minutes,slot_minutes,manage_cutoff_hours,authorized_by_user_id) ON booking_pages TO kova_app"))
        conn.execute(text("GRANT UPDATE(resource_id,starts_at,status,version,manage_version,seated_at,released_at) ON table_reservations TO kova_app"))
        conn.execute(text("GRANT UPDATE(name,description,duration_minutes,is_active,version) ON booking_services TO kova_app"))
        conn.execute(text("GRANT UPDATE(weekly,exceptions,version) ON booking_availability TO kova_app"))
        conn.execute(text("GRANT UPDATE(customer_id,appointment_id,starts_at,ends_at,status,version,manage_version) ON public_bookings TO kova_app"))
        conn.execute(text("GRANT UPDATE (code, manufactured_on, rotation_on, expires_on) ON inventory_lots TO kova_app"))
        conn.execute(text("GRANT UPDATE (status) ON purchase_orders TO kova_app"))
        conn.execute(text("GRANT UPDATE (enabled, version, authorized_by_user_id, enabled_since, updated_at) ON automation_rules TO kova_app"))
        conn.execute(text("GRANT UPDATE (status, version, resolved_at) ON automation_runs TO kova_app"))
        conn.execute(text("GRANT UPDATE (processed_at) ON business_events TO kova_app"))
        conn.execute(text("GRANT UPDATE (status, shared_at, accepted_at, customer_order_id, updated_by_user_id, version, updated_at) ON customer_quotes TO kova_app"))
        conn.execute(text("GRANT SELECT ON messaging_app_sync TO kova_app"))
        conn.execute(text("GRANT SELECT, INSERT ON messaging_reservation_policies TO kova_app"))
        conn.execute(text("GRANT UPDATE(enabled,binding_id,authorized_by_user_id,version,daily_limit,enabled_since,updated_at) ON messaging_reservation_policies TO kova_app"))
        conn.execute(text("GRANT UPDATE(state,message_id) ON messaging_reservation_notices TO kova_app"))
        conn.execute(text("GRANT UPDATE(history_state, progress, updated_at) ON messaging_app_sync TO kova_app"))
        conn.execute(text("GRANT UPDATE(name, removed, changed_at) ON messaging_app_contacts TO kova_app"))
        conn.execute(text("GRANT UPDATE(cursor, state, encrypted_payload) ON messaging_webhook_batches TO kova_app"))
        conn.execute(text("GRANT SELECT ON messaging_channel_bindings TO kova_app"))
        conn.execute(text("GRANT SELECT ON messaging_channel_connections, messaging_signup_sessions TO kova_app"))
        conn.execute(text("GRANT UPDATE(status, assigned_user_id, due_at, version, updated_at, resolved_at) ON service_cases TO kova_app"))
        conn.execute(text("GRANT UPDATE(name, is_active, version, updated_at) ON appointment_resources TO kova_app"))
        conn.execute(text("GRANT UPDATE(starts_at, ends_at, note, status, version, updated_at) ON appointments TO kova_app"))
        conn.execute(text("GRANT UPDATE(status, version, resolved_at) ON appointment_reminders TO kova_app"))

        conn.execute(text("GRANT UPDATE(status, customer_id, opportunity_id, customer_order_id, version, resolved_at) ON crm_catalog_requests TO kova_app"))
        conn.execute(text("GRANT UPDATE(enabled, review_delay_days, rebuy_delay_days, version, authorized_by_user_id, enabled_since, updated_at) ON crm_followup_policies TO kova_app"))
        conn.execute(text("GRANT UPDATE(status, note, due_at, assigned_user_id, version, resolved_at) ON crm_followup_tasks TO kova_app"))
        conn.execute(text("GRANT UPDATE(customer_id, status, automation_paused, assigned_user_id, last_inbound_at, version, updated_at) ON messaging_conversations TO kova_app"))
        conn.execute(text("GRANT UPDATE(state, binding_id, provider_message_id, contact_fingerprint, version, error_code, updated_at) ON messaging_messages TO kova_app"))
        conn.execute(text("GRANT UPDATE (matched_amount, status, version, reasons, confirmed_by_user_id, reversal_reason, updated_at) ON reconciliation_matches TO kova_app"))
        conn.execute(text("GRANT UPDATE (received_quantity, closed_at, difference_reason) ON purchase_order_items TO kova_app"))
        conn.execute(text(
            "GRANT UPDATE (deposit_minimum_percent, cancelled_deposit_policy, updated_by_user_id, "
            "updated_at) ON customer_order_settings TO kova_app"
        ))
        conn.execute(text(
            "GRANT UPDATE (name, alert_minutes, position, is_active, updated_at) "
            "ON prep_stations TO kova_app"
        ))
        conn.execute(text("GRANT UPDATE (last_number) ON prep_daily_numbers TO kova_app"))
        conn.execute(text(
            "GRANT UPDATE (description, value, min_purchase, starts_at, ends_at, max_uses, "
            "max_uses_per_customer, is_active, version, updated_at) ON coupons TO kova_app"
        ))
        conn.execute(text("GRANT UPDATE (status, released_at) ON coupon_redemptions TO kova_app"))
        conn.execute(text(
            "GRANT UPDATE (status, version, preparing_at, ready_at, delivered_at, "
            "updated_by_user_id, updated_at) ON prep_tickets TO kova_app"
        ))
        conn.execute(text(
            "GRANT UPDATE (name, position, is_active, updated_at) ON dining_tables TO kova_app"
        ))
        conn.execute(text(
            "GRANT UPDATE (table_id, status, version, closed_at, closed_by_user_id, "
            "sale_order_id, cancel_reason, updated_at) ON open_tabs TO kova_app"
        ))
        conn.execute(text(
            "GRANT UPDATE (round_number, status, removed_by_user_id, removed_at, remove_reason) "
            "ON open_tab_items TO kova_app"
        ))
        conn.execute(text(
            "GRANT UPDATE (status, version, preparing_at, ready_at, delivered_at, "
            "updated_by_user_id, updated_at) ON tab_prep_tickets TO kova_app"
        ))
        conn.execute(text(
            "GRANT UPDATE (last_used_at, revoked_at, revoked_by_user_id) ON pos_devices TO kova_app"
        ))
        conn.execute(text("GRANT SELECT, INSERT, DELETE ON staff_pins TO kova_app"))
        conn.execute(text(
            "GRANT UPDATE (display_name, pin_hash, failed_attempts, locked_until, updated_at) "
            "ON staff_pins TO kova_app"
        ))
        conn.execute(text("GRANT UPDATE (fiscal_data) ON fiscal_issuer_profiles TO kova_app"))
        conn.execute(text(
            "GRANT UPDATE (organization_id, issuer_snapshot, state, operation_id, creation_rejected, "
            "last_error_code, updated_at) ON cfdi_enrollments TO kova_app"
        ))
        conn.execute(text(
            "GRANT UPDATE (organization_id, encrypted_api_key, issuer_rfc, production_ready, "
            "certificate_expires_at, refreshed_at) ON cfdi_connections TO kova_app"
        ))
        conn.execute(text(
            "GRANT UPDATE (state, provider_id, uuid, xml_bytes, last_error_code, cancellation_status, "
            "cancellation_key, cancellation_hash, cancellation_payload, confirmed_at, canceled_at, "
            "updated_at) ON cfdi_documents TO kova_app"
        ))
        conn.execute(text("GRANT INSERT ON anonymous_telemetry_events TO kova_app"))
        conn.execute(text("GRANT SELECT ON tenants TO kova_app"))
        conn.execute(text("GRANT UPDATE (name, updated_at) ON tenants TO kova_app"))
        conn.execute(text("GRANT SELECT ON users TO kova_app"))
        conn.execute(text("GRANT UPDATE (id) ON TABLE order_fiscal_snapshots TO kova_app"))
        conn.execute(
            text("GRANT UPDATE (id) ON TABLE fiscal_global_draft_batches TO kova_app")
        )


@pytest.fixture(scope="session")
def owner_engine(apply_migrations):  # noqa: ARG001
    """Owner/superuser engine — seeds and cleans up committed rows for the RLS
    test (bypasses RLS, like migrations and the privileged runtime engine)."""
    return _engine


@pytest.fixture(scope="session")
def kova_app_engine(apply_migrations):  # noqa: ARG001
    """Least-privilege, non-owner engine subject to RLS. This is the only way to
    prove tenant_isolation actually blocks at the SQL layer — the app's own test
    connection runs as the owner (transactional-isolation fixture), so it can't."""
    _provision_kova_app()
    url = make_url(settings.database_url).set(
        username="kova_app", password=_KOVA_APP_PASSWORD
    )
    app_engine = create_engine(url, poolclass=NullPool, future=True)
    yield app_engine
    app_engine.dispose()


@pytest.fixture
def db(apply_migrations):  # noqa: ARG001
    connection = _engine.connect()
    transaction = connection.begin()
    session = Session(bind=connection, join_transaction_mode="create_savepoint")

    def override_get_db():
        try:
            yield session
        finally:
            # The production dependency closes its request-local session.
            # Tests reuse one transaction, so discard the request branch too.
            session.info.pop("kova_branch_id", None)
            session.info.pop("kova_allowed_branch_id", None)

    # Route BOTH the normal and the privileged dependency to the single
    # transactional session. In production get_privileged_db opens a separate
    # (RLS-bypassing) connection, but in tests a second real connection would sit
    # outside this transaction and deadlock against the row locks it holds
    # (e.g. login's SELECT ... FOR UPDATE). One session keeps tests isolated and
    # lock-free; RLS bypass itself is proven separately in test_rls_enforcement.py.
    fastapi_app.dependency_overrides[get_db] = override_get_db
    fastapi_app.dependency_overrides[get_privileged_db] = override_get_db
    yield session
    fastapi_app.dependency_overrides.clear()
    session.close()
    transaction.rollback()
    connection.close()


@pytest.fixture(autouse=True)
def _clear_ops_cache():
    """The ops connector cache is a process-wide singleton; clear it between
    tests so a cached (e.g. not_configured) result can't leak across cases."""
    from app.ops.cache import ops_cache

    ops_cache.clear()
    yield
    ops_cache.clear()


@pytest.fixture(autouse=True)
def auto_csrf_for_test_clients(monkeypatch):
    """Make ad-hoc TestClient(app) instances behave like the shared fixture."""
    original_init = TestClient.__init__

    def init_with_auto_csrf(self, *args, **kwargs):
        original_init(self, *args, **kwargs)
        _install_auto_csrf(self)

    monkeypatch.setattr(TestClient, "__init__", init_with_auto_csrf)


@pytest.fixture
def client(db):
    test_client = TestClient(fastapi_app, raise_server_exceptions=True)

    # Auto-echo the CSRF cookie into the X-CSRF-Token header for state-changing
    # requests. Real browsers don't do this — our SPA wires it explicitly — but
    # in tests we want existing POST/PUT/PATCH/DELETE specs to keep working
    # without rewriting every call site. Negative CSRF tests construct their
    # own TestClient or pass `headers={"x-csrf-token": "..."}` explicitly to
    # override.
    original_request = test_client.request
    unsafe_methods = {"POST", "PUT", "PATCH", "DELETE"}

    def request_with_csrf(method, url, **kwargs):
        if method.upper() in unsafe_methods:
            headers = dict(kwargs.get("headers") or {})
            token = test_client.cookies.get("csrf_token")
            if token and not any(k.lower() == "x-csrf-token" for k in headers):
                headers["x-csrf-token"] = token
            # Browsers attach Origin to every state-changing request; TestClient
            # does not. Public endpoints now verify it (see
            # app.shared.origin.require_trusted_origin), so mirror the browser
            # here rather than making every existing spec set it by hand.
            # Negative tests override by passing `origin` explicitly.
            if not any(k.lower() == "origin" for k in headers):
                headers["origin"] = settings.frontend_url
            kwargs["headers"] = headers
        return original_request(method, url, **kwargs)

    test_client.request = request_with_csrf  # type: ignore[method-assign]
    return test_client
