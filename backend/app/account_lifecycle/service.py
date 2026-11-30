import csv
import io
import json
import logging
import tempfile
import zipfile
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import BinaryIO
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import select, text
from sqlalchemy.orm import Session

from app.account_lifecycle.models import AccountDeletionRequest
from app.audit import service as audit_service
from app.auth.models import User
from app.auth.service import verify_password
from app.billing import repository as billing_repository
from app.billing import service as billing_service
from app.config import settings
from app.tenants.models import Tenant

logger = logging.getLogger(__name__)


class AccountPurgeBatchError(RuntimeError):
    """Signals a partial purge after successful accounts were committed."""

    def __init__(self, *, purged: int, failed: int) -> None:
        super().__init__("one or more account purges failed")
        self.purged = purged
        self.failed = failed


@dataclass(frozen=True)
class ExportTable:
    """Public account-export contract for one directly-owned tenant table."""

    name: str
    columns: tuple[str, ...]


# Account exports are a public portability surface. Keep this allowlist explicit:
# adding a tenant_id column to an internal table must never publish it implicitly.
def _columns(value: str) -> tuple[str, ...]:
    return tuple(value.split())


_EXPORT_TABLES = (
    ExportTable("messaging_reservation_policies", _columns(
        "id tenant_id branch_id binding_id enabled authorized_by_user_id version daily_limit "
        "enabled_since updated_at"
    )),
    ExportTable("messaging_reservation_notices", _columns(
        "id tenant_id branch_id appointment_id booking_id reservation_id source_revision "
        "kind state starts_at due_at created_at message_id policy_version"
    )),
    ExportTable("table_reservations", _columns(
        "id tenant_id branch_id resource_id customer_id guest_name phone party_size "
        "timezone starts_at status version created_at seated_at released_at"
    )),
    ExportTable("table_reservation_history", _columns(
        "id tenant_id branch_id reservation_id version action actor_user_id resource_id "
        "starts_at status created_at"
    )),
    ExportTable("loyalty_appearances", _columns(
        "id tenant_id branch_id color use_business_logo version"
    )),
    ExportTable("booking_pages", _columns(
        "id tenant_id branch_id enabled version link_version horizon_days "
        "notice_minutes slot_minutes manage_cutoff_hours authorized_by_user_id mode"
    )),
    ExportTable("booking_services", _columns(
        "id tenant_id branch_id name description duration_minutes is_active version"
    )),
    ExportTable("booking_service_resources", _columns(
        "id tenant_id branch_id service_id resource_id"
    )),
    ExportTable("booking_availability", _columns(
        "id tenant_id branch_id resource_id weekly exceptions version"
    )),
    ExportTable("public_bookings", _columns(
        "id tenant_id branch_id service_id resource_id customer_id appointment_id "
        "guest_name phone title timezone starts_at ends_at status version created_at"
    )),
    ExportTable("booking_history", _columns(
        "id tenant_id branch_id booking_id version action actor_user_id starts_at "
        "ends_at created_at status details"
    )),
    ExportTable("drawer_devices", _columns(
        "id tenant_id branch_id name pin auto_open last_seen_at revoked_at created_at"
    )),
    ExportTable("drawer_commands", _columns(
        "id tenant_id branch_id device_id request_key kind order_id requested_by_user_id "
        "reason status created_at expires_at acknowledged_at"
    )),
    ExportTable(
        "inventory_lots",
        _columns(
            "id tenant_id product_id code is_unknown manufactured_on "
            "rotation_on expires_on rotation_label created_at"
        ),
    ),
    ExportTable(
        "inventory_lot_allocations",
        _columns("id tenant_id branch_id product_id movement_id lot_id quantity_delta"),
    ),
    ExportTable(
        "inventory_lot_reservations",
        _columns("id tenant_id branch_id product_id reservation_id lot_id quantity"),
    ),
    ExportTable(
        "cfdi_connections",
        _columns(
            "id tenant_id environment organization_id issuer_rfc production_ready "
            "certificate_expires_at refreshed_at"
        ),
    ),
    ExportTable(
        "cfdi_enrollments",
        _columns(
            "tenant_id organization_id issuer_snapshot state last_error_code created_at updated_at"
        ),
    ),
    ExportTable(
        "cfdi_documents",
        _columns(
            "id tenant_id branch_id order_id request_id connection_id environment organization_id "
            "state external_id provider_id uuid payload total_amount last_error_code "
            "cancellation_status cancellation_payload confirmed_at canceled_at "
            "created_by_user_id created_at updated_at"
        ),
    ),
    ExportTable(
        "customers",
        _columns("id tenant_id name email phone is_active created_at updated_at"),
    ),
    ExportTable(
        "crm_opportunities",
        _columns("id tenant_id branch_id customer_id title stage estimated_amount "
                 "assigned_user_id next_action due_at note version created_by_user_id "
                 "updated_by_user_id created_at updated_at"),
    ),
    ExportTable(
        "customer_contact_consents",
        _columns("id tenant_id branch_id customer_id channel purpose enabled source version "
                 "updated_at"),
    ),
    ExportTable(
        "public_catalogs",
        _columns("id tenant_id branch_id title description whatsapp_phone enabled version "
                 "link_version updated_at"),
    ),
    ExportTable("public_catalog_items", _columns("id tenant_id catalog_id product_id")),
    ExportTable("public_catalog_links", _columns("slug tenant_id catalog_id link_version")),
    ExportTable("customer_quotes", _columns(
        "id tenant_id branch_id customer_id opportunity_id folio customer_name customer_phone "
        "status total_amount "
        "expires_at shared_at accepted_at customer_order_id created_by_user_id updated_by_user_id "
        "version created_at updated_at")),
    ExportTable("customer_quote_items", _columns(
        "id tenant_id branch_id quote_id product_id product_name quantity unit_price_amount "
        "line_total_amount")),
    ExportTable("crm_catalog_requests", _columns(
        "id tenant_id branch_id catalog_id name contact message product_ids status "
        "customer_id opportunity_id order_lines origin customer_order_id "
        "version created_at resolved_at")),
    ExportTable("service_cases", _columns(
        "id tenant_id branch_id customer_id sale_order_id customer_order_id title status "
        "assigned_user_id due_at version created_by_user_id created_at updated_at resolved_at")),
    ExportTable("service_case_events", _columns(
        "id tenant_id branch_id case_id case_version kind actor_user_id status "
        "assigned_user_id due_at note created_at")),
    ExportTable("appointment_resources", _columns(
        "id tenant_id branch_id name timezone kind is_active version created_at updated_at")),

    ExportTable("appointments", _columns(
        "id tenant_id branch_id resource_id customer_id title starts_at ends_at note "
        "status version created_by_user_id created_at updated_at")),

    ExportTable("appointment_sales", _columns(
        "id tenant_id branch_id appointment_id sale_order_id actor_user_id created_at")),

    ExportTable("appointment_history", _columns(
        "id tenant_id branch_id appointment_id appointment_version action status "
        "starts_at ends_at note actor_user_id created_at")),

    ExportTable("appointment_reminders", _columns(
        "id tenant_id branch_id appointment_id appointment_version status due_at "
        "version created_at resolved_at")),

    ExportTable("loyalty_policy_revisions", _columns(
        "id tenant_id branch_id version enabled spend_amount points_per_step "
        "authorized_by_user_id effective_at")),

    ExportTable("loyalty_entries", _columns(
        "id tenant_id branch_id customer_id sale_order_id policy_revision_id kind "
        "source_id points benefit recorded_by_user_id created_at")),

    ExportTable("loyalty_reward_revisions", _columns(
        "id tenant_id branch_id version enabled title points_cost discount_amount "
        "authorized_by_user_id effective_at")),
    ExportTable("loyalty_reward_redemptions", _columns(
        "id tenant_id branch_id customer_id sale_order_id reward_revision_id ledger_entry_id "
        "title points_cost discount_amount created_by_user_id created_at")),

    ExportTable("loyalty_enrollment_policies", _columns(
        "id tenant_id branch_id version enabled authorized_by_user_id created_at")),
    ExportTable("loyalty_members", _columns(
        "id tenant_id branch_id customer_id enrollment_policy_id code created_at expires_at")),

    ExportTable("crm_followup_policies", _columns(
        "id tenant_id branch_id enabled review_delay_days rebuy_delay_days version "
        "authorized_by_user_id enabled_since updated_at")),
    ExportTable("crm_followup_tasks", _columns(
        "id tenant_id branch_id customer_id sale_order_id kind status title note due_at "
        "assigned_user_id version created_at resolved_at")),
    ExportTable("messaging_app_contacts", _columns(
        "id tenant_id branch_id external_party name removed changed_at")),
    ExportTable("messaging_conversations", _columns(
        "id tenant_id branch_id customer_id subject origin status automation_paused "
        "assigned_user_id last_inbound_at version created_at updated_at")),
    ExportTable("messaging_messages", _columns(
        "id tenant_id branch_id conversation_id source_run_id direction body message_type "
        "state purpose source "
        "requested_by_user_id version error_code created_at updated_at")),
    ExportTable("reconciliation_import_batches", _columns(
        "id tenant_id branch_id content_sha256 parser_version source_type row_count "
        "created_by_user_id created_at")),
    ExportTable("settlement_entries", _columns(
        "id tenant_id branch_id batch_id settled_at gross_amount fee_amount net_amount "
        "currency payment_method external_reference_masked row_fingerprint")),
    ExportTable("reconciliation_matches", _columns(
        "id tenant_id branch_id settlement_entry_id payment_id order_id matched_amount status "
        "version reasons confirmed_by_user_id reversal_reason created_at updated_at")),
    ExportTable(
        "suppliers",
        _columns("id tenant_id name contact is_active created_at"),
    ),
    ExportTable(
        "purchase_orders",
        _columns(
            "id tenant_id branch_id supplier_id supplier_name status notes "
            "created_by_user_id created_at"
        ),
    ),
    ExportTable(
        "purchase_order_items",
        _columns(
            "id tenant_id purchase_order_id product_id product_name quantity "
            "received_quantity unit_cost units_per_purchase purchase_unit_label closed_at "
            "difference_reason"
        ),
    ),
    ExportTable(
        "inventory_transfers",
        _columns(
            "id tenant_id source_branch_id destination_branch_id product_id product_name quantity "
            "reason created_by_user_id created_at"
        ),
    ),
    ExportTable(
        "fiscal_issuer_profiles",
        _columns("tenant_id fiscal_data"),
    ),
    ExportTable(
        "invoice_requests",
        _columns(
            "id tenant_id branch_id order_id status issuer_snapshot recipient_snapshot "
            "pricing_snapshot total_amount created_at"
        ),
    ),
    ExportTable("branches", _columns("id tenant_id name address created_at")),
    ExportTable(
        "categories",
        _columns("id tenant_id name description sort_order is_active created_at updated_at"),
    ),
    ExportTable(
        "products",
        _columns(
            "id tenant_id category_id name description sku barcode price_amount cost_price "
            "track_inventory is_sellable stock_unit purchase_unit_label purchase_unit_quantity "
            "prep_station_id track_lots rotation_label rotation_days expiry_days "
            "low_stock_threshold is_active image_url image_position_x "
            "image_position_y image_zoom created_at updated_at"
        ),
    ),
    ExportTable(
        "product_image_files",
        _columns("id tenant_id product_id content_type byte_size created_at updated_at"),
    ),
    ExportTable(
        "modifier_groups",
        _columns(
            "id tenant_id name is_required min_selections max_selections sort_order is_active "
            "created_at updated_at"
        ),
    ),
    ExportTable(
        "modifier_options",
        _columns(
            "id tenant_id group_id name price_delta sort_order is_active created_at updated_at"
        ),
    ),
    ExportTable(
        "product_modifier_groups",
        _columns("id tenant_id product_id modifier_group_id sort_order"),
    ),
    ExportTable(
        "orders",
        _columns(
            "id tenant_id branch_id client_uuid shift_id created_by_user_id status subtotal_amount "
            "total_amount discount_amount tax_rate tax_amount customer_id occurred_at "
            "created_at updated_at"
        ),
    ),
    ExportTable(
        "order_items",
        _columns(
            "id tenant_id order_id product_id lot_tracked product_name quantity "
            "unit_price_amount unit_cost "
            "line_total_amount discount_amount tax_amount"
        ),
    ),
    ExportTable(
        "order_item_modifiers",
        _columns(
            "id tenant_id order_item_id modifier_group_id modifier_group_name "
            "modifier_option_id modifier_option_name price_delta_amount"
        ),
    ),
    ExportTable(
        "payments",
        _columns(
            "id tenant_id order_id method amount_amount amount_tendered_amount "
            "change_due_amount reference deposit_applied created_at"
        ),
    ),
    ExportTable(
        "inventory_movements",
        _columns(
            "id tenant_id branch_id product_id order_id order_item_id production_batch_id "
            "lot_tracked movement_type quantity_delta "
            "stock_on_hand_after "
            "reason reason_code created_by_user_id created_at"
        ),
    ),
    ExportTable(
        "refund_payments",
        _columns("id tenant_id branch_id refund_id method amount"),
    ),
    ExportTable(
        "recipes",
        _columns(
            "id tenant_id product_id version mode batch_yield effective_from created_by_user_id "
            "created_at"
        ),
    ),
    ExportTable(
        "production_batches",
        _columns(
            "id tenant_id branch_id product_id recipe_id batches expected_quantity "
            "actual_quantity waste_reason_code ingredient_cost unit_cost catalog_cost_updated "
            "notes created_by_user_id created_at"
        ),
    ),
    ExportTable(
        "recipe_lines",
        _columns("id tenant_id recipe_id ingredient_product_id quantity"),
    ),
    ExportTable(
        "modifier_option_consumptions",
        _columns("id tenant_id modifier_option_id ingredient_product_id quantity"),
    ),
    ExportTable(
        "refunds",
        _columns(
            "id tenant_id branch_id order_id created_by_user_id reason refunded_amount "
            "refund_payment_method created_at"
        ),
    ),
    ExportTable(
        "voids",
        _columns("id tenant_id branch_id order_id created_by_user_id reason created_at"),
    ),
    ExportTable(
        "shifts",
        _columns(
            "id tenant_id branch_id opened_by_user_id closed_by_user_id status opening_cash_amount "
            "actual_cash_amount expected_cash_amount reconciliation_status variance_amount "
            "opened_at closed_at"
        ),
    ),
    ExportTable(
        "cash_movements",
        _columns(
            "id tenant_id branch_id shift_id type amount reason created_by_user_id created_at"
        ),
    ),
    ExportTable(
        "expenses",
        _columns(
            "id tenant_id branch_id category amount expense_date note created_by_user_id "
            "created_at "
            "updated_at"
        ),
    ),
    ExportTable(
        "customer_orders",
        _columns(
            "id tenant_id branch_id folio status fulfillment_type source_channel customer_id "
            "customer_name customer_phone delivery_address delivery_reference promised_at note "
            "subtotal_amount total_amount sale_order_id version created_by_user_id "
            "updated_by_user_id cancelled_by_user_id cancellation_reason cancellation_note "
            "confirmed_at ready_at fulfilled_at cancelled_at created_at updated_at"
        ),
    ),
    ExportTable(
        "customer_order_items",
        _columns(
            "id tenant_id customer_order_id product_id product_name quantity unit_price_amount "
            "line_total_amount note"
        ),
    ),
    ExportTable(
        "coupons",
        _columns(
            "id tenant_id code description kind value min_purchase starts_at ends_at max_uses "
            "max_uses_per_customer is_active version created_by_user_id created_at updated_at"
        ),
    ),
    ExportTable(
        "coupon_redemptions",
        _columns(
            "id tenant_id branch_id coupon_id sale_order_id customer_id code discount_amount "
            "status created_by_user_id created_at released_at"
        ),
    ),
    ExportTable(
        "prep_stations",
        _columns("id tenant_id name alert_minutes position is_active created_at updated_at"),
    ),
    ExportTable(
        "dining_tables",
        _columns("id tenant_id branch_id name position is_active created_at updated_at"),
    ),
    ExportTable(
        "open_tabs",
        _columns(
            "id tenant_id branch_id table_id status version opened_by_user_id opened_at "
            "closed_at closed_by_user_id sale_order_id cancel_reason updated_at"
        ),
    ),
    ExportTable(
        "open_tab_items",
        _columns(
            "id tenant_id branch_id tab_id product_id product_name quantity unit_price_amount "
            "line_total_amount modifiers note round_number status added_by_user_id added_at "
            "removed_by_user_id removed_at remove_reason"
        ),
    ),
    ExportTable(
        "tab_prep_tickets",
        _columns(
            "id tenant_id branch_id tab_id round_number station_id number local_date status "
            "version received_at preparing_at ready_at delivered_at updated_by_user_id updated_at"
        ),
    ),
    ExportTable(
        "prep_tickets",
        _columns(
            "id tenant_id branch_id order_id station_id number local_date status version "
            "received_at preparing_at ready_at delivered_at updated_by_user_id updated_at"
        ),
    ),
    ExportTable(
        "prep_daily_numbers",
        _columns("tenant_id branch_id local_date last_number"),
    ),
    ExportTable(
        "customer_order_deposits",
        _columns(
            "id tenant_id branch_id customer_order_id kind method amount reference reason "
            "shift_id created_by_user_id created_at"
        ),
    ),
    ExportTable(
        "customer_order_settings",
        _columns(
            "tenant_id deposit_minimum_percent cancelled_deposit_policy updated_by_user_id "
            "updated_at"
        ),
    ),
    ExportTable(
        "customer_order_item_modifiers",
        _columns(
            "id tenant_id customer_order_item_id modifier_group_id modifier_group_name "
            "modifier_option_id modifier_option_name price_delta_amount"
        ),
    ),
    ExportTable(
        "inventory_reservations",
        _columns(
            "id tenant_id branch_id customer_order_id product_id lot_tracked quantity status "
            "created_at updated_at"
        ),
    ),
    ExportTable(
        "tenant_business_profiles",
        _columns(
            "tenant_id public_name support_email support_phone timezone locale currency "
            "created_at updated_at"
        ),
    ),
    ExportTable(
        "tenant_receipt_settings",
        _columns(
            "tenant_id receipt_business_name footer tax_contact_text logo_url paper_width_mm "
            "default_tax_rate "
            "created_at updated_at"
        ),
    ),
    ExportTable(
        "tenant_logo_files",
        _columns("id tenant_id content_type byte_size created_at updated_at"),
    ),
    ExportTable(
        "tenant_onboarding_state",
        _columns(
            "tenant_id business_profile_completed receipt_settings_completed "
            "first_product_completed inventory_completed shift_opened_completed "
            "first_sale_completed billing_completed created_at updated_at"
        ),
    ),
    ExportTable(
        "membership_invitations",
        _columns(
            "id tenant_id email role status invited_by_user_id created_at accepted_at "
            "revoked_at expires_at"
        ),
    ),
    ExportTable(
        "subscriptions",
        _columns(
            "id tenant_id status plan_name currency amount_minor_units current_period_start "
            "current_period_end trial_ends_at past_due_at grace_period_ends_at "
            "cancel_at_period_end canceled_at created_at updated_at"
        ),
    ),
    ExportTable(
        "order_fiscal_snapshots",
        _columns(
            "id tenant_id order_id gross_amount discount_total_amount tax_total_amount "
            "total_amount pricing_engine_version tax_catalog_version tax_calculation_status "
            "currency individual_fiscal_status created_at"
        ),
    ),
    ExportTable(
        "order_item_fiscal_snapshots",
        _columns(
            "id tenant_id order_id order_item_id product_id product_name quantity "
            "unit_price_amount gross_line_amount line_discount_amount "
            "order_discount_allocated_amount net_before_tax_amount tax_total_amount "
            "line_total_amount tax_object_code_snapshot product_service_code_snapshot "
            "unit_code_snapshot tax_calculation_status created_at"
        ),
    ),
    ExportTable(
        "order_item_tax_snapshots",
        _columns(
            "id tenant_id order_id order_item_id direction tax_code factor_type base_amount "
            "rate_or_quota tax_amount catalog_version created_at"
        ),
    ),
    ExportTable(
        "fiscal_global_draft_settings",
        _columns(
            "tenant_id frequency weekly_close_day monthly_close_day auto_close_enabled "
            "auto_processed_through created_by_user_id updated_by_user_id created_at updated_at"
        ),
    ),
    ExportTable(
        "fiscal_global_draft_batches",
        _columns(
            "id tenant_id frequency period_start period_end timezone status document_kind "
            "fiscal_status gross_amount discount_total_amount tax_total_amount total_amount "
            "refund_total_amount net_total_amount order_count "
            "excluded_individually_confirmed_count business_name_snapshot "
            "package_schema_version tax_calculation_status adjustment_total_amount "
            "adjusted_net_amount adjustment_count data_quality_warnings created_by_user_id "
            "closed_at created_at"
        ),
    ),
    ExportTable(
        "fiscal_global_draft_orders",
        _columns("id tenant_id batch_id order_id refund_total_amount net_total_amount created_at"),
    ),
    ExportTable(
        "fiscal_individual_invoice_events",
        _columns(
            "id tenant_id order_id status external_reference issued_at created_by_user_id "
            "created_at"
        ),
    ),
    ExportTable(
        "fiscal_global_draft_adjustments",
        _columns(
            "id tenant_id batch_id original_batch_id order_id source_refund_id source_event_id "
            "adjustment_type amount occurred_at created_at"
        ),
    ),
)
# Explicit forward-compatible portability fields. Metadata only decides whether
# these reviewed fields exist; it never discovers additional exportable data.
_COMPAT_EXPORT_TABLES = (
    ExportTable("loyalty_reward_revisions", _columns(
        "id tenant_id branch_id version enabled title points_cost discount_amount "
        "authorized_by_user_id effective_at")),
    ExportTable("loyalty_reward_redemptions", _columns(
        "id tenant_id branch_id customer_id sale_order_id reward_revision_id ledger_entry_id "
        "title points_cost discount_amount created_by_user_id created_at")),
    ExportTable("loyalty_enrollment_policies", _columns(
        "id tenant_id branch_id version enabled authorized_by_user_id created_at")),
    ExportTable("loyalty_members", _columns(
        "id tenant_id branch_id customer_id enrollment_policy_id code created_at expires_at")),
)
_COMPAT_REQUEST_COLUMNS = _columns("order_lines origin customer_order_id")
_COMPAT_DELETE_ORDER = (
    "loyalty_members",
    "loyalty_enrollment_policies",
    "loyalty_reward_redemptions",
    "loyalty_reward_revisions",
)


def _export_specs(db: Session) -> tuple[ExportTable, ...]:
    available: dict[str, set[str]] = {}
    for table, column in db.execute(text(
        "SELECT c.relname,a.attname FROM pg_catalog.pg_class c "
        "JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace "
        "JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid "
        "WHERE n.nspname='public' AND a.attnum>0 AND NOT a.attisdropped AND c.relname IN "
        "('crm_catalog_requests','loyalty_reward_revisions','loyalty_reward_redemptions',"
        "'loyalty_enrollment_policies','loyalty_members')"
    )):
        available.setdefault(table, set()).add(column)
    specs = []
    for spec in _EXPORT_TABLES:
        if spec.name == "crm_catalog_requests":
            present = available.get(spec.name, set()) & set(_COMPAT_REQUEST_COLUMNS)
            if present:
                if present != set(_COMPAT_REQUEST_COLUMNS):
                    raise RuntimeError("account export compatibility schema is incomplete")
                missing_columns = (
                    column for column in _COMPAT_REQUEST_COLUMNS if column not in spec.columns
                )
                spec = ExportTable(spec.name, (*spec.columns, *missing_columns))
        specs.append(spec)
    for spec in _COMPAT_EXPORT_TABLES:
        if spec.name in available and spec.name not in {item.name for item in specs}:
            if not set(spec.columns) <= available[spec.name]:
                raise RuntimeError("account export compatibility schema is incomplete")
            specs.append(spec)
    return tuple(specs)


_EXPORTABLE_TENANT_TABLES = frozenset(spec.name for spec in _EXPORT_TABLES) | {
    "memberships",
    # Exported through the explicit refunds join below; tenant_id is now stored
    # as a database ownership invariant but does not change the CSV contract.
    "refund_items",
}
_NON_EXPORTABLE_TENANT_TABLES = frozenset(
    {
        "account_deletion_requests",
        "assistant_records",
        "assistant_chunks",
        "automation_rules",
        "automation_runs",
        "business_events",
        "messaging_channel_bindings",
        "messaging_channel_connections",
        "messaging_signup_sessions",
        "messaging_app_sync",
        "messaging_webhook_batches",
        "messaging_channel_events",
        "audit_logs",
        # Internal retry payload and Stripe session capability are not account exports.
        "billing_checkout_attempts",
        "idempotency_keys",
        "ops_notes",
        "sessions",
        # Quick cashier switch: device tokens and PIN hashes are credentials (ADR-048).
        "pos_devices",
        "staff_pins",
        "telemetry_events",
        "webhook_events",
    }
)

# Children and cross-links come before their parents. These tables comprise the
# approved account-ownership graph; unknown tenant tables stop a purge instead
# of silently leaving data behind.
_TENANT_DELETE_ORDER = (
    "messaging_reservation_notices",
    "messaging_reservation_policies",
    "table_reservation_history", "table_reservations",
    "booking_history", "public_bookings", "booking_service_resources", "booking_availability",
    "booking_services", "booking_pages", "loyalty_appearances",

    "service_case_events",
    "service_cases",
    "appointment_reminders",
    "appointment_sales",
    "appointment_history",
    "appointments",
    "appointment_resources",
    "loyalty_members",
    "loyalty_enrollment_policies",
    "loyalty_reward_redemptions",
    "loyalty_entries",
    "loyalty_reward_revisions",
    "loyalty_policy_revisions",
    "messaging_webhook_batches",
    "messaging_app_contacts",
    "messaging_app_sync",
    "messaging_channel_events",
    "messaging_messages",
    "messaging_conversations",
    "messaging_channel_connections",
    "messaging_signup_sessions",
    "messaging_channel_bindings",
    "crm_followup_tasks",
    "crm_followup_policies",
    "crm_catalog_requests",
    "customer_quote_items",
    "customer_quotes",
    "reconciliation_matches",
    "settlement_entries",
    "reconciliation_import_batches",
    "automation_runs",
    "business_events",
    "automation_rules",
    "crm_opportunities",
    "customer_contact_consents",
    "public_catalog_items",
    "public_catalog_links",
    "public_catalogs",
    "drawer_commands",
    "drawer_devices",
    "assistant_chunks",
    "assistant_records",
    "cfdi_documents",
    "cfdi_connections",
    "cfdi_enrollments",
    "invoice_requests",
    "fiscal_issuer_profiles",
    "inventory_lot_reservations",
    "inventory_lot_allocations",
    "inventory_lots",
    "inventory_transfers",
    "purchase_order_items",
    "purchase_orders",
    "suppliers",
    "fiscal_global_draft_adjustments",
    "fiscal_global_draft_orders",
    "order_item_tax_snapshots",
    "order_item_fiscal_snapshots",
    "order_fiscal_snapshots",
    "fiscal_individual_invoice_events",
    "fiscal_global_draft_batches",
    "fiscal_global_draft_settings",
    "refund_payments",
    "refunds",
    "voids",
    "order_item_modifiers",
    "payments",
    "inventory_movements",
    "production_batches",
    "order_items",
    "coupon_redemptions",
    "coupons",
    "tab_prep_tickets",
    "open_tab_items",
    "open_tabs",
    "dining_tables",
    "prep_tickets",
    "prep_daily_numbers",
    "customer_order_deposits",
    "customer_order_settings",
    "customer_order_item_modifiers",
    "inventory_reservations",
    "customer_order_items",
    "customer_orders",
    "orders",
    "customers",
    "recipe_lines",
    "recipes",
    "modifier_option_consumptions",
    "product_modifier_groups",
    "product_image_files",
    "modifier_options",
    "modifier_groups",
    "products",
    "prep_stations",
    "categories",
    "cash_movements",
    "shifts",
    "expenses",
    "tenant_business_profiles",
    "tenant_receipt_settings",
    "tenant_logo_files",
    "tenant_onboarding_state",
    "membership_invitations",
    "subscriptions",
    "billing_checkout_attempts",
    "idempotency_keys",
    "telemetry_events",
    "sessions",
    "staff_pins",
    "pos_devices",
    "memberships",
    "audit_logs",
    "webhook_events",
    "ops_notes",
    "branches",
)
_PURGE_TENANT_TABLES = frozenset(_TENANT_DELETE_ORDER) | frozenset(_COMPAT_DELETE_ORDER) | {
    "account_deletion_requests",
    "refund_items",
}


def _csv_value(value: object) -> object:
    if value is None:
        return ""
    if isinstance(value, (dict, list)):
        return json.dumps(value, ensure_ascii=False, sort_keys=True, default=str)
    if isinstance(value, (datetime, UUID, Decimal)):
        return str(value)
    if isinstance(value, bytes):
        return "[archivo binario omitido]"
    # Prevent spreadsheet formula injection when an owner opens a CSV in Excel
    # or Sheets. The apostrophe is displayed as a literal marker by those apps.
    if isinstance(value, str) and value.startswith(("=", "+", "-", "@", "\t", "\r")):
        return "'" + value
    return value


def _write_csv_entry(
    archive: zipfile.ZipFile,
    *,
    name: str,
    columns: Iterable[str],
    rows: Iterable[Iterable[object]],
) -> int:
    count = 0
    with archive.open(name, "w") as raw:
        output = io.TextIOWrapper(raw, encoding="utf-8", newline="", write_through=True)
        writer = csv.writer(output)
        writer.writerow(columns)
        for row in rows:
            writer.writerow([_csv_value(value) for value in row])
            count += 1
        output.detach()
    return count


def build_account_export(db: Session, *, tenant_id: UUID) -> BinaryIO:
    """Build the reviewed tenant-only account portability archive.

    The export contract deliberately lists tables and columns instead of
    discovering them. RLS remains active and every query also carries a tenant
    predicate as defense in depth.
    """

    # Stays in memory for small businesses and rolls to an OS-managed temporary
    # file after 8 MiB, preventing a large account from exhausting API memory.
    buffer = tempfile.SpooledTemporaryFile(max_size=8 * 1024 * 1024, mode="w+b")
    exported_at = datetime.now(UTC)
    manifest: dict[str, object] = {
        "exported_at": exported_at.isoformat(),
        "format": "Kova account export v2",
        "tenant_id": str(tenant_id),
        "tables": {},
    }
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for spec in _export_specs(db):
            columns_sql = ", ".join(f'"{column}"' for column in spec.columns)
            result = db.execute(
                text(f'SELECT {columns_sql} FROM "{spec.name}" WHERE tenant_id = :tenant_id'),
                {"tenant_id": tenant_id},
            )
            count = _write_csv_entry(
                archive,
                name=f"datos/{spec.name}.csv",
                columns=spec.columns,
                rows=result,
            )
            manifest["tables"][spec.name] = count  # type: ignore[index]

        # Fiscal XML is the business's issued evidence, not a replaceable image.
        # Preserve its exact bytes in the portability archive without credentials.
        fiscal_xml = db.execute(
            text(
                "SELECT id, environment, xml_bytes FROM cfdi_documents "
                "WHERE tenant_id = :tenant_id AND xml_bytes IS NOT NULL ORDER BY id"
            ),
            {"tenant_id": tenant_id},
        )
        xml_count = 0
        for document_id, environment, xml_bytes in fiscal_xml:
            archive.writestr(f"cfdi/{environment}/{document_id}.xml", bytes(xml_bytes))
            xml_count += 1
        manifest["fiscal_xml_files"] = xml_count

        # refund_items has indirect ownership through refunds. The explicit
        # tenant-safe join makes partial and repeated refunds reconstructable.
        refund_items = db.execute(
            text(
                "SELECT ri.id, ri.refund_id, ri.order_item_id, ri.quantity, "
                "ri.unit_price_amount, ri.line_total_amount "
                "FROM refund_items ri "
                "JOIN refunds r ON r.id = ri.refund_id "
                "WHERE r.tenant_id = :tenant_id"
            ),
            {"tenant_id": tenant_id},
        )
        refund_item_columns = list(refund_items.keys())
        refund_item_count = _write_csv_entry(
            archive,
            name="datos/refund_items.csv",
            columns=refund_item_columns,
            rows=refund_items,
        )
        manifest["tables"]["refund_items"] = refund_item_count  # type: ignore[index]

        tenant = db.get(Tenant, tenant_id)
        if tenant:
            _write_csv_entry(
                archive,
                name="datos/tenant.csv",
                columns=["id", "name", "slug", "is_active", "created_at", "updated_at"],
                rows=[
                    [
                        tenant.id,
                        tenant.name,
                        tenant.slug,
                        tenant.is_active,
                        tenant.created_at,
                        tenant.updated_at,
                    ]
                ],
            )
            manifest["tables"]["tenant"] = 1  # type: ignore[index]
        members = db.execute(
            text(
                "SELECT m.id AS membership_id, m.user_id, u.email, m.role, "
                "m.is_active, m.allowed_branch_id, m.created_at FROM memberships m "
                "JOIN users u ON u.id = m.user_id WHERE m.tenant_id = :tenant_id "
                "ORDER BY m.created_at"
            ),
            {"tenant_id": tenant_id},
        )
        member_columns = list(members.keys())
        member_count = _write_csv_entry(
            archive,
            name="datos/miembros.csv",
            columns=member_columns,
            rows=members,
        )
        manifest["tables"]["miembros"] = member_count  # type: ignore[index]
        archive.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2))
        archive.writestr(
            "LEEME.txt",
            "Exportación de cuenta Kova. Los importes conservan la precisión almacenada "
            "y las fechas están en formato ISO. Los archivos binarios se omiten; sus "
            "metadatos permanecen en los CSV. Los XML fiscales disponibles se conservan "
            "en cfdi/test o cfdi/live. Los documentos de prueba no tienen validez fiscal. "
            "Las llaves de proveedores se excluyen de esta exportación. Conserva tus CFDI "
            "antes de eliminar la cuenta; la eliminación en Kova no cancela un CFDI ante el SAT.\n",
        )
    buffer.seek(0)
    return buffer


def get_deletion_status(db: Session, *, tenant_id: UUID) -> AccountDeletionRequest | None:
    return db.scalar(
        select(AccountDeletionRequest).where(
            AccountDeletionRequest.tenant_id == tenant_id,
            AccountDeletionRequest.status == "pending",
        )
    )


def _get_latest_deletion_request(db: Session, *, tenant_id: UUID) -> AccountDeletionRequest | None:
    return db.scalar(
        select(AccountDeletionRequest).where(AccountDeletionRequest.tenant_id == tenant_id)
    )


def schedule_deletion(
    db: Session,
    *,
    tenant_id: UUID,
    user: User,
    password: str,
    tenant_name: str,
) -> AccountDeletionRequest:
    tenant = db.get(Tenant, tenant_id)
    if not tenant or tenant.name != tenant_name.strip():
        raise HTTPException(status_code=400, detail="El nombre del negocio no coincide")
    if not verify_password(password, user.hashed_password):
        raise HTTPException(status_code=401, detail="Contraseña incorrecta")

    billing_repository.lock_billing_tenant(db, tenant_id=tenant_id)
    existing = get_deletion_status(db, tenant_id=tenant_id)
    if existing:
        return existing

    # Billing cancellation is an existing idempotent contract. The data purge
    # never precedes an already-paid Stripe period.
    billing_service.cancel_subscription(db, tenant_id=tenant_id, user_id=user.id, commit=False)
    subscription = billing_repository.get_subscription_by_tenant(db, tenant_id=tenant_id)
    purge_after = datetime.now(UTC) + timedelta(days=settings.account_deletion_grace_days)
    if subscription and subscription.current_period_end:
        period_end = subscription.current_period_end
        if period_end.tzinfo is None:
            period_end = period_end.replace(tzinfo=UTC)
        purge_after = max(purge_after, period_end)

    request = _get_latest_deletion_request(db, tenant_id=tenant_id)
    if request:
        request.requested_by_user_id = user.id
        request.status = "pending"
        request.requested_at = datetime.now(UTC)
        request.purge_after = purge_after
        request.canceled_at = None
        request.completed_at = None
    else:
        request = AccountDeletionRequest(
            tenant_id=tenant_id,
            requested_by_user_id=user.id,
            purge_after=purge_after,
        )
        db.add(request)
    db.flush()
    audit_service.log(
        db,
        action="account.deletion_scheduled",
        tenant_id=tenant_id,
        user_id=user.id,
        resource_type="account_deletion_request",
        resource_id=request.id,
        changes={"purge_after": purge_after.isoformat()},
    )
    db.commit()
    db.refresh(request)
    return request


def cancel_deletion(
    db: Session, *, tenant_id: UUID, user_id: UUID
) -> AccountDeletionRequest | None:
    request = get_deletion_status(db, tenant_id=tenant_id)
    if not request:
        return None
    request.status = "canceled"
    request.canceled_at = datetime.now(UTC)
    audit_service.log(
        db,
        action="account.deletion_canceled",
        tenant_id=tenant_id,
        user_id=user_id,
        resource_type="account_deletion_request",
        resource_id=request.id,
    )
    db.commit()
    db.refresh(request)
    return request


def purge_due_accounts(db: Session, *, now: datetime | None = None) -> int:
    current = now or datetime.now(UTC)
    purged = 0
    failed = 0
    attempted: set[UUID] = set()
    while True:
        query = (
            select(AccountDeletionRequest)
            .where(
                AccountDeletionRequest.status == "pending",
                AccountDeletionRequest.purge_after <= current,
            )
            .order_by(AccountDeletionRequest.purge_after, AccountDeletionRequest.id)
            .limit(1)
            .with_for_update(skip_locked=True)
        )
        if attempted:
            query = query.where(AccountDeletionRequest.id.not_in(attempted))
        request = db.scalar(query)
        if request is None:
            db.rollback()
            break

        request_id = request.id
        attempted.add(request_id)
        try:
            _purge_account_graph(db, request=request, completed_at=current)
            db.commit()
            purged += 1
        except Exception as exc:
            db.rollback()
            failed += 1
            # Do not log the tenant, user, database error text or SQL values.
            # The tombstone request id and exception class are enough to locate
            # and retry the failed account without leaking customer data.
            logger.error(
                "account_purge_failed request_id=%s error_type=%s",
                request_id,
                type(exc).__name__,
            )
    if failed:
        # Successful accounts are already committed. Raising keeps the
        # scheduler red so the pending tombstones are not silently abandoned.
        raise AccountPurgeBatchError(purged=purged, failed=failed)
    return purged


def _purge_account_graph(
    db: Session,
    *,
    request: AccountDeletionRequest,
    completed_at: datetime,
) -> None:
    tenant_id = request.tenant_id
    schema_tables = frozenset(
        db.execute(
            text(
                "SELECT table_name FROM information_schema.columns "
                "WHERE table_schema = 'public' AND column_name = 'tenant_id'"
            )
        ).scalars()
    )
    unknown_tables = schema_tables - _PURGE_TENANT_TABLES
    if unknown_tables:
        raise RuntimeError("account purge ownership graph is incomplete")

    # Do not erase the only mapping for a potentially billable external attempt.
    billing_service.assert_checkout_resolved_for_account_purge(db, tenant_id=tenant_id)

    from app.assistant.storage import purge_tenant as purge_assistant_objects

    purge_assistant_objects(db, tenant_id)

    # Immutable fiscal history may only be physically removed as part of this
    # privileged whole-account purge. SET LOCAL cannot leak after commit/rollback.
    db.execute(text("SET LOCAL app.allow_fiscal_history_delete = 'on'"))
    user_ids = list(
        db.execute(
            text("SELECT user_id FROM memberships WHERE tenant_id = :tenant_id"),
            {"tenant_id": tenant_id},
        ).scalars()
    )

    # refund_items is the only indirectly-owned table in the current graph.
    db.execute(
        text(
            "DELETE FROM refund_items ri USING refunds r "
            "WHERE ri.refund_id = r.id AND r.tenant_id = :tenant_id"
        ),
        {"tenant_id": tenant_id},
    )
    for table_name in _TENANT_DELETE_ORDER:
        db.execute(
            text(f'DELETE FROM "{table_name}" WHERE tenant_id = :tenant_id'),
            {"tenant_id": tenant_id},
        )

    db.execute(
        text("DELETE FROM tenants WHERE id = :tenant_id"),
        {"tenant_id": tenant_id},
    )
    request.status = "completed"
    request.completed_at = completed_at
    request.requested_by_user_id = None
    db.flush()

    for user_id in user_ids:
        db.execute(
            text(
                "DELETE FROM users WHERE id = :user_id "
                "AND NOT EXISTS (SELECT 1 FROM memberships WHERE user_id = :user_id) "
                "AND NOT EXISTS (SELECT 1 FROM ops_notes WHERE author_user_id = :user_id)"
            ),
            {"user_id": user_id},
        )
