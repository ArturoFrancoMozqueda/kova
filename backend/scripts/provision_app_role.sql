-- Provision the least-privilege application role `kova_app`.
--
-- WHY: The backend must connect to Postgres as a NON-owner, NON-superuser role
-- so that Row-Level Security (RLS) tenant_isolation policies actually apply at
-- runtime. The table owner / superuser bypasses ENABLE ROW LEVEL SECURITY, and
-- even FORCE ROW LEVEL SECURITY is bypassed by superusers and roles with
-- BYPASSRLS. `kova_app` is explicitly NOSUPERUSER NOBYPASSRLS, so every
-- tenant_isolation policy is enforced against it. See PLAN-02 and ADR-009.
--
-- WHERE THIS RUNS:
--   * Local dev / CI: against the docker/CI Postgres, as the superuser `pos`.
--   * Supabase (staging/prod): as the project owner role (`postgres`), which
--     retains BYPASSRLS — run this once from the SQL editor or via psql.
--
-- SECRETS: the role password is NEVER committed. Pass it as a psql variable:
--   psql "$MIGRATION_DATABASE_URL" \
--     -v kova_app_password="$KOVA_APP_DB_PASSWORD" \
--     -f backend/scripts/provision_app_role.sql
-- In local/CI the password is a throwaway dev value (see docker-compose / CI).
--
-- IDEMPOTENT: safe to re-run. Creates the role if missing, otherwise only
-- (re)applies grants and refreshes the password.

\set ON_ERROR_STOP on

-- 1. Role (created without a password if none is supplied; grants still apply).
DO
$$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kova_app') THEN
        CREATE ROLE kova_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
    END IF;
END
$$;

-- 2. Refresh the password when one is provided (skipped if the variable is unset).
\if :{?kova_app_password}
ALTER ROLE kova_app WITH PASSWORD :'kova_app_password';
\endif

-- 3. Connect + schema usage.
GRANT CONNECT ON DATABASE :"DBNAME" TO kova_app;
GRANT USAGE ON SCHEMA public TO kova_app;

-- 4. Start from no table/sequence privileges. New tables require an explicit
-- decision in this inventory, so reprovisioning cannot reopen internal tables.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM kova_app;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM kova_app;
REVOKE CREATE ON SCHEMA public FROM kova_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM kova_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM kova_app;
-- PostgreSQL's built-in PUBLIC function grant is global. A schema-scoped
-- REVOKE cannot override it, so this statement intentionally omits IN SCHEMA.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- Supabase Data API roles have no direct-table contract in Kova.
DO
$$
DECLARE role_name text;
BEGIN
    FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
            EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', role_name);
            EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', role_name);
            EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM %I', role_name);
            EXECUTE format('REVOKE CREATE ON SCHEMA public FROM %I', role_name);
            EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I', role_name);
            EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I', role_name);
            EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM %I', role_name);
        END IF;
    END LOOP;
END
$$;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;

-- Supabase owns provider-created objects as `supabase_admin`. Its managed
-- defaults historically granted Data API roles access to every new object,
-- independently from the defaults of the `postgres` migration owner above.
-- Kova has no direct Data API contract, so close that future-object path too.
DO
$$
DECLARE role_name text;
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_admin')
       AND pg_has_role(current_user, 'supabase_admin', 'USAGE') THEN
        FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
            IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
                EXECUTE format(
                    'ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public REVOKE ALL ON TABLES FROM %I',
                    role_name
                );
                EXECUTE format(
                    'ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I',
                    role_name
                );
                EXECUTE format(
                    'ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM %I',
                    role_name
                );
            END IF;
        END LOOP;
        ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin
            REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
    ELSIF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_admin') THEN
        RAISE NOTICE 'supabase_admin defaults require the Data API exposure setting to be disabled in the Supabase dashboard';
    END IF;
END
$$;

-- 5. Explicit runtime matrix. Missing tables are skipped for compatibility
-- with databases intentionally stopped at an older migration revision.
DO
$$
DECLARE
    table_name text;
    privilege_list text;
BEGIN
    FOR table_name, privilege_list IN
        SELECT * FROM (VALUES
            ('automation_rules', 'SELECT, INSERT'),
            ('automation_runs', 'SELECT, INSERT'),
            ('business_events', 'SELECT, INSERT'),
            ('billing_checkout_attempts', 'SELECT, INSERT, UPDATE'),
            ('crm_opportunities', 'SELECT, INSERT, UPDATE'),
            ('crm_catalog_requests', 'SELECT, INSERT'),
            ('service_cases', 'SELECT, INSERT'),
            ('service_case_events', 'SELECT, INSERT'),
            ('loyalty_appearances', 'SELECT, INSERT'),
            ('booking_pages', 'SELECT, INSERT'),
            ('booking_services', 'SELECT, INSERT'),
            ('booking_service_resources', 'SELECT, INSERT, DELETE'),
            ('booking_availability', 'SELECT, INSERT'),
            ('public_bookings', 'SELECT, INSERT'),
            ('booking_history', 'SELECT, INSERT'),
            ('table_reservations', 'SELECT, INSERT'),
            ('table_reservation_history', 'SELECT, INSERT'),
            ('appointment_resources', 'SELECT, INSERT'),
            ('appointments', 'SELECT, INSERT'),
            ('appointment_sales', 'SELECT, INSERT'),
            ('appointment_history', 'SELECT, INSERT'),
            ('appointment_reminders', 'SELECT, INSERT'),
            ('loyalty_policy_revisions', 'SELECT, INSERT'),
            ('loyalty_entries', 'SELECT, INSERT'),
            ('loyalty_reward_revisions', 'SELECT, INSERT'),
            ('loyalty_reward_redemptions', 'SELECT, INSERT'),
            ('loyalty_enrollment_policies', 'SELECT, INSERT'),
            ('loyalty_members', 'SELECT, INSERT'),
            ('crm_followup_policies', 'SELECT, INSERT'),
            ('crm_followup_tasks', 'SELECT, INSERT'),
            ('messaging_channel_bindings', 'SELECT'),
            ('messaging_channel_connections', 'SELECT'),
            ('messaging_signup_sessions', 'SELECT'),
            ('messaging_app_sync', 'SELECT'),
            ('messaging_app_contacts', 'SELECT, INSERT'),
            ('messaging_webhook_batches', 'SELECT, INSERT'),
            ('messaging_reservation_notices', 'SELECT, INSERT'),
            ('messaging_reservation_policies', 'SELECT, INSERT'),
            ('messaging_conversations', 'SELECT, INSERT'),
            ('messaging_messages', 'SELECT, INSERT'),
            ('messaging_channel_events', 'SELECT, INSERT'),
            ('customer_quotes', 'SELECT, INSERT'),
            ('customer_quote_items', 'SELECT, INSERT'),
            ('customer_contact_consents', 'SELECT, INSERT, UPDATE'),
            ('public_catalogs', 'SELECT, INSERT, UPDATE'),
            ('public_catalog_items', 'SELECT, INSERT, DELETE'),
            ('public_catalog_links', 'SELECT, INSERT'),
            ('reconciliation_import_batches', 'SELECT, INSERT'),
            ('settlement_entries', 'SELECT, INSERT'),
            ('reconciliation_matches', 'SELECT, INSERT'),
            ('account_deletion_requests', 'SELECT, INSERT, UPDATE'),
            ('categories', 'SELECT, INSERT, UPDATE'),
            ('branches', 'SELECT, INSERT'),
            ('customers', 'SELECT, INSERT, UPDATE'),
            ('suppliers', 'SELECT, INSERT'),
            ('purchase_orders', 'SELECT, INSERT'),
            ('purchase_order_items', 'SELECT, INSERT'),
            ('inventory_transfers', 'SELECT, INSERT'),
            ('fiscal_issuer_profiles', 'SELECT, INSERT'),
            ('invoice_requests', 'SELECT, INSERT'),
            ('cfdi_connections', 'SELECT, INSERT'),
            ('cfdi_enrollments', 'SELECT, INSERT'),
            ('cfdi_documents', 'SELECT, INSERT'),
            ('drawer_devices', 'SELECT, INSERT, UPDATE'),
            ('drawer_commands', 'SELECT, INSERT, UPDATE'),
            ('customer_order_item_modifiers', 'SELECT, INSERT, DELETE'),
            ('customer_order_items', 'SELECT, INSERT, DELETE'),
            ('customer_orders', 'SELECT, INSERT, UPDATE'),
            ('expenses', 'SELECT, INSERT, UPDATE, DELETE'),
            ('inventory_reservations', 'SELECT, INSERT, UPDATE'),
            ('membership_invitations', 'SELECT, INSERT, UPDATE'),
            ('modifier_groups', 'SELECT, INSERT, UPDATE'),
            ('modifier_options', 'SELECT, INSERT, UPDATE'),
            ('product_image_files', 'SELECT, INSERT, UPDATE, DELETE'),
            ('product_modifier_groups', 'SELECT, INSERT, DELETE'),
            ('products', 'SELECT, INSERT, UPDATE'),
            ('tenant_business_profiles', 'SELECT, INSERT, UPDATE'),
            ('tenant_logo_files', 'SELECT, INSERT, UPDATE, DELETE'),
            ('tenant_onboarding_state', 'SELECT, INSERT, UPDATE'),
            ('tenant_receipt_settings', 'SELECT, INSERT, UPDATE'),
            ('idempotency_keys', 'SELECT, INSERT, UPDATE'),
            ('memberships', 'SELECT, UPDATE'),
            ('orders', 'SELECT, INSERT, UPDATE'),
            ('sessions', 'SELECT, UPDATE'),
            ('shifts', 'SELECT, INSERT, UPDATE'),
            ('subscriptions', 'SELECT, INSERT, UPDATE'),
            ('audit_logs', 'INSERT'),
            ('cash_movements', 'SELECT, INSERT'),
            ('inventory_lots', 'SELECT, INSERT'),
            ('inventory_lot_allocations', 'SELECT, INSERT'),
            ('inventory_lot_reservations', 'SELECT, INSERT, DELETE'),
            ('inventory_movements', 'SELECT, INSERT'),
            ('order_item_modifiers', 'SELECT, INSERT'),
            ('order_items', 'SELECT, INSERT'),
            ('payments', 'SELECT, INSERT'),
            ('refund_items', 'SELECT, INSERT'),
            ('refund_payments', 'SELECT, INSERT'),
            ('recipes', 'SELECT, INSERT'),
            ('recipe_lines', 'SELECT, INSERT'),
            ('production_batches', 'SELECT, INSERT'),
            ('customer_order_deposits', 'SELECT, INSERT'),
            ('customer_order_settings', 'SELECT, INSERT'),
            ('prep_stations', 'SELECT, INSERT'),
            ('prep_daily_numbers', 'SELECT, INSERT'),
            ('prep_tickets', 'SELECT, INSERT'),
            ('coupons', 'SELECT, INSERT'),
            ('coupon_redemptions', 'SELECT, INSERT'),
            ('dining_tables', 'SELECT, INSERT'),
            ('open_tabs', 'SELECT, INSERT'),
            ('open_tab_items', 'SELECT, INSERT'),
            ('tab_prep_tickets', 'SELECT, INSERT'),
            ('pos_devices', 'SELECT, INSERT'),
            ('staff_pins', 'SELECT, INSERT, DELETE'),
            ('modifier_option_consumptions', 'SELECT, INSERT, DELETE'),
            ('refunds', 'SELECT, INSERT'),
            ('telemetry_events', 'INSERT'),
            ('voids', 'SELECT, INSERT'),
            ('order_fiscal_snapshots', 'SELECT, INSERT'),
            ('order_item_fiscal_snapshots', 'SELECT, INSERT'),
            ('order_item_tax_snapshots', 'SELECT, INSERT'),
            ('fiscal_global_draft_batches', 'SELECT, INSERT'),
            ('fiscal_global_draft_orders', 'SELECT, INSERT'),
            ('fiscal_individual_invoice_events', 'SELECT, INSERT'),
            ('fiscal_global_draft_adjustments', 'SELECT, INSERT'),
            ('fiscal_global_draft_settings', 'SELECT, INSERT, UPDATE'),
            ('anonymous_telemetry_events', 'INSERT'),
            ('tenants', 'SELECT'),
            ('users', 'SELECT')
        ) AS grants(table_name, privilege_list)
    LOOP
        IF to_regclass(format('public.%I', table_name)) IS NOT NULL THEN
            EXECUTE format('GRANT %s ON TABLE %I TO kova_app', privilege_list, table_name);
        END IF;
    END LOOP;
END
$$;

-- Business profile updates mirror public_name onto the owning tenant. Keep the
-- grant column-scoped so runtime cannot alter slug, lifecycle or feature flags.
GRANT UPDATE (name, updated_at) ON TABLE tenants TO kova_app;

DO $$ BEGIN
    IF to_regclass('public.automation_rules') IS NOT NULL THEN
        GRANT UPDATE (enabled, version, authorized_by_user_id, enabled_since, updated_at)
            ON automation_rules TO kova_app;
        GRANT UPDATE (status, version, resolved_at) ON automation_runs TO kova_app;
        GRANT UPDATE (processed_at) ON business_events TO kova_app;
    END IF;
    IF to_regclass('public.reconciliation_matches') IS NOT NULL THEN
        GRANT UPDATE (matched_amount, status, version, reasons, confirmed_by_user_id,
                      reversal_reason, updated_at) ON reconciliation_matches TO kova_app;
    END IF;
    IF to_regclass('public.customer_quotes') IS NOT NULL THEN
        GRANT UPDATE (status, shared_at, accepted_at, customer_order_id,
                      updated_by_user_id, version, updated_at) ON customer_quotes TO kova_app;
    END IF;
    IF to_regclass('public.crm_catalog_requests') IS NOT NULL THEN
        GRANT UPDATE(status, customer_id, opportunity_id, customer_order_id, version, resolved_at)
            ON crm_catalog_requests TO kova_app;
        GRANT UPDATE(enabled, review_delay_days, rebuy_delay_days, version,
                     authorized_by_user_id, enabled_since, updated_at)
            ON crm_followup_policies TO kova_app;
        GRANT UPDATE(status, note, due_at, assigned_user_id, version, resolved_at)
            ON crm_followup_tasks TO kova_app;
    END IF;
    IF to_regclass('public.service_cases') IS NOT NULL THEN
        GRANT UPDATE(status, assigned_user_id, due_at, version, updated_at, resolved_at)
            ON service_cases TO kova_app;
    END IF;
    IF to_regclass('public.appointment_resources') IS NOT NULL THEN
        GRANT UPDATE(name, is_active, version, updated_at) ON appointment_resources TO kova_app;
    END IF;
    IF to_regclass('public.appointments') IS NOT NULL THEN
        GRANT UPDATE(starts_at, ends_at, note, status, version, updated_at) ON appointments TO kova_app;
    END IF;
    IF to_regclass('public.appointment_reminders') IS NOT NULL THEN
        GRANT UPDATE(status, version, resolved_at) ON appointment_reminders TO kova_app;
    END IF;
    IF to_regclass('public.messaging_app_sync') IS NOT NULL THEN
        GRANT UPDATE(history_state, progress, updated_at) ON messaging_app_sync TO kova_app;
        GRANT UPDATE(name, removed, changed_at) ON messaging_app_contacts TO kova_app;
        GRANT UPDATE(cursor, state, encrypted_payload) ON messaging_webhook_batches TO kova_app;
    END IF;
    IF to_regclass('public.messaging_reservation_notices') IS NOT NULL THEN
        GRANT UPDATE(state,message_id) ON messaging_reservation_notices TO kova_app;
        GRANT UPDATE(enabled,binding_id,authorized_by_user_id,version,daily_limit,enabled_since,updated_at) ON messaging_reservation_policies TO kova_app;
    END IF;
    IF to_regclass('public.messaging_conversations') IS NOT NULL THEN
        GRANT UPDATE(customer_id, status, automation_paused, assigned_user_id,
                     last_inbound_at, version, updated_at)
            ON messaging_conversations TO kova_app;
        GRANT UPDATE(state, binding_id, provider_message_id, contact_fingerprint,
                     version, error_code, updated_at)
            ON messaging_messages TO kova_app;
    END IF;
END $$;

DO $$ BEGIN
    IF to_regclass('public.table_reservations') IS NOT NULL THEN
        GRANT UPDATE(mode) ON booking_pages TO kova_app;
        GRANT UPDATE(resource_id,starts_at,status,version,manage_version,seated_at,released_at) ON table_reservations TO kova_app;
    END IF;
END $$;

-- PostgreSQL requires UPDATE privilege for SELECT ... FOR UPDATE. Limiting it
-- to immutable id columns permits row locks while triggers reject mutation.
DO
$$
DECLARE table_name text;
BEGIN
    FOREACH table_name IN ARRAY ARRAY[
        'order_fiscal_snapshots', 'fiscal_global_draft_batches'
    ] LOOP
        IF to_regclass(format('public.%I', table_name)) IS NOT NULL THEN
            EXECUTE format('GRANT UPDATE (id) ON TABLE %I TO kova_app', table_name);
        END IF;
    END LOOP;
END
$$;

DO $$ BEGIN
    IF to_regclass('public.inventory_lots') IS NOT NULL THEN
        GRANT UPDATE (code, manufactured_on, rotation_on, expires_on) ON inventory_lots TO kova_app;
    END IF;
    IF to_regclass('public.purchase_orders') IS NOT NULL THEN
        GRANT UPDATE (status) ON TABLE purchase_orders TO kova_app;
        GRANT UPDATE (received_quantity) ON TABLE purchase_order_items TO kova_app;
    END IF;
    IF to_regclass('public.coupons') IS NOT NULL THEN
        GRANT UPDATE (description, value, min_purchase, starts_at, ends_at, max_uses,
            max_uses_per_customer, is_active, version, updated_at) ON TABLE coupons TO kova_app;
        GRANT UPDATE (status, released_at) ON TABLE coupon_redemptions TO kova_app;
    END IF;
    IF to_regclass('public.prep_tickets') IS NOT NULL THEN
        GRANT UPDATE (name, alert_minutes, position, is_active, updated_at) ON TABLE prep_stations
            TO kova_app;
        GRANT UPDATE (last_number) ON TABLE prep_daily_numbers TO kova_app;
        GRANT UPDATE (status, version, preparing_at, ready_at, delivered_at, updated_by_user_id,
            updated_at) ON TABLE prep_tickets TO kova_app;
    END IF;
    -- Quick cashier switch (0120); absent on earlier revisions.
    IF to_regclass('public.staff_pins') IS NOT NULL THEN
        GRANT UPDATE (last_used_at, revoked_at, revoked_by_user_id) ON TABLE pos_devices TO kova_app;
        GRANT UPDATE (display_name, pin_hash, failed_attempts, locked_until, updated_at)
            ON TABLE staff_pins TO kova_app;
    END IF;
    -- Tables and open tabs (0119); absent on earlier revisions.
    IF to_regclass('public.tab_prep_tickets') IS NOT NULL THEN
        GRANT UPDATE (name, position, is_active, updated_at) ON TABLE dining_tables TO kova_app;
        GRANT UPDATE (table_id, status, version, closed_at, closed_by_user_id, sale_order_id,
            cancel_reason, updated_at) ON TABLE open_tabs TO kova_app;
        GRANT UPDATE (round_number, status, removed_by_user_id, removed_at, remove_reason)
            ON TABLE open_tab_items TO kova_app;
        GRANT UPDATE (status, version, preparing_at, ready_at, delivered_at, updated_by_user_id,
            updated_at) ON TABLE tab_prep_tickets TO kova_app;
    END IF;
    IF to_regclass('public.customer_order_settings') IS NOT NULL THEN
        GRANT UPDATE (deposit_minimum_percent, cancelled_deposit_policy, updated_by_user_id,
            updated_at) ON TABLE customer_order_settings TO kova_app;
    END IF;
    -- Receiving differences (0113); absent on earlier revisions.
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
               AND table_name = 'purchase_order_items' AND column_name = 'difference_reason') THEN
        GRANT UPDATE (closed_at, difference_reason) ON TABLE purchase_order_items TO kova_app;
    END IF;
    IF to_regclass('public.fiscal_issuer_profiles') IS NOT NULL THEN
        GRANT UPDATE (fiscal_data) ON TABLE fiscal_issuer_profiles TO kova_app;
    END IF;
    IF to_regclass('public.cfdi_enrollments') IS NOT NULL THEN
        GRANT UPDATE (organization_id, issuer_snapshot, state, operation_id, creation_rejected, last_error_code,
            updated_at) ON cfdi_enrollments TO kova_app;
    END IF;
    IF to_regclass('public.cfdi_connections') IS NOT NULL THEN
        GRANT UPDATE (organization_id, encrypted_api_key, issuer_rfc, production_ready,
            certificate_expires_at, refreshed_at) ON cfdi_connections TO kova_app;
        GRANT UPDATE (state, provider_id, uuid, xml_bytes, last_error_code, cancellation_status,
            cancellation_key, cancellation_hash, cancellation_payload, confirmed_at, canceled_at,
            updated_at) ON cfdi_documents TO kova_app;
    END IF;
    IF to_regclass('public.branches') IS NOT NULL THEN
        GRANT UPDATE (name, address) ON TABLE branches TO kova_app;
    END IF;
END $$;

-- Assistant content stays behind tenant RLS and restrictive user/document ACLs.
GRANT SELECT, INSERT, UPDATE, DELETE ON assistant_records, assistant_chunks TO kova_app;
GRANT USAGE ON SCHEMA assistant_control, extensions TO kova_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA assistant_control TO kova_app;
GRANT EXECUTE ON FUNCTION extensions.cosine_distance(extensions.vector,extensions.vector) TO kova_app;

-- Scheduling writes are restricted to workflow columns; ownership and guest snapshots are immutable.
DO $$ BEGIN
    IF to_regclass('public.booking_pages') IS NOT NULL THEN
        GRANT UPDATE(color,use_business_logo,version) ON loyalty_appearances TO kova_app;
        GRANT UPDATE(enabled,version,link_version,horizon_days,notice_minutes,slot_minutes,manage_cutoff_hours,authorized_by_user_id) ON booking_pages TO kova_app;
        GRANT UPDATE(name,description,duration_minutes,is_active,version) ON booking_services TO kova_app;
        GRANT UPDATE(weekly,exceptions,version) ON booking_availability TO kova_app;
        GRANT UPDATE(customer_id,appointment_id,starts_at,ends_at,status,version,manage_version) ON public_bookings TO kova_app;
    END IF;
END $$;
