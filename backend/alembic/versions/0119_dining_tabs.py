"""Tables with open tabs: a list of tables per branch, one open tab per table.

A tab collects items as they are ordered (price frozen when added), sends them to
the preparation queue in rounds and becomes one sale when it is charged (ADR-047).
`tab_prep_tickets` holds each round's work per station; the counter-sale
`prep_tickets` are untouched, so the previous app version never reads tab rows.

Additive for the previous app version: no tables means no tabs. Downgrade is
refused once a tab exists.
"""

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision = "0119_dining_tabs"
down_revision = "0118_movement_unit_cost"
branch_labels = None
depends_on = None


def _secure(table: str, grants: str) -> None:
    op.execute(f"ALTER TABLE {table} ENABLE ROW LEVEL SECURITY")
    op.execute(f"ALTER TABLE {table} FORCE ROW LEVEL SECURITY")
    op.execute(f"""CREATE POLICY tenant_isolation ON {table} FOR ALL
        USING (tenant_id::text = current_setting('app.tenant_id', true))
        WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true))""")
    op.execute(f"REVOKE ALL ON {table} FROM PUBLIC")
    for role in ("anon", "authenticated", "service_role"):
        op.execute(f"""DO $$ BEGIN
            IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='{role}') THEN
                REVOKE ALL ON {table} FROM {role};
            END IF;
        END $$""")
    op.execute(f"""DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='kova_app') THEN
            {grants}
        END IF;
    END $$""")


def _timestamps():
    return [
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False,
                  server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False,
                  server_default=sa.func.now()),
    ]


def upgrade():
    op.create_table(
        "dining_tables",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("tenant_id", sa.Uuid(), nullable=False, index=True),
        sa.Column("branch_id", sa.Uuid(), nullable=False, index=True),
        sa.Column("name", sa.String(40), nullable=False),
        sa.Column("position", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.true()),
        *_timestamps(),
        sa.ForeignKeyConstraint(["tenant_id", "branch_id"], ["branches.tenant_id", "branches.id"],
                                name="fk_dining_tables_branch"),
        sa.UniqueConstraint("tenant_id", "branch_id", "id", name="uq_dining_tables_owner"),
        sa.CheckConstraint("length(btrim(name)) > 0", name="ck_dining_tables_name"),
    )
    op.create_index("uq_dining_tables_active_name", "dining_tables",
                    ["tenant_id", "branch_id", sa.text("lower(name)")], unique=True,
                    postgresql_where=sa.text("is_active"))
    _secure(
        "dining_tables",
        "GRANT SELECT, INSERT ON dining_tables TO kova_app; "
        "GRANT UPDATE (name, position, is_active, updated_at) ON dining_tables TO kova_app;",
    )

    op.create_table(
        "open_tabs",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("tenant_id", sa.Uuid(), nullable=False, index=True),
        sa.Column("branch_id", sa.Uuid(), nullable=False, index=True),
        sa.Column("table_id", sa.Uuid(), nullable=False),
        sa.Column("status", sa.String(16), nullable=False, server_default="open"),
        sa.Column("version", sa.Integer(), nullable=False, server_default="1"),
        sa.Column("opened_by_user_id", sa.Uuid(), nullable=False),
        sa.Column("opened_at", sa.DateTime(timezone=True), nullable=False,
                  server_default=sa.func.now()),
        sa.Column("closed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("closed_by_user_id", sa.Uuid(), nullable=True),
        sa.Column("sale_order_id", sa.Uuid(), nullable=True),
        sa.Column("cancel_reason", sa.String(200), nullable=True),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False,
                  server_default=sa.func.now()),
        sa.ForeignKeyConstraint(["tenant_id", "branch_id"], ["branches.tenant_id", "branches.id"],
                                name="fk_open_tabs_branch"),
        sa.ForeignKeyConstraint(["tenant_id", "branch_id", "table_id"],
                                ["dining_tables.tenant_id", "dining_tables.branch_id",
                                 "dining_tables.id"], name="fk_open_tabs_table"),
        sa.ForeignKeyConstraint(["tenant_id", "branch_id", "sale_order_id"],
                                ["orders.tenant_id", "orders.branch_id", "orders.id"],
                                name="fk_open_tabs_sale"),
        sa.UniqueConstraint("tenant_id", "branch_id", "id", name="uq_open_tabs_owner"),
        sa.UniqueConstraint("sale_order_id", name="uq_open_tabs_sale"),
        sa.CheckConstraint("status IN ('open', 'paid', 'cancelled')", name="ck_open_tabs_status"),
        sa.CheckConstraint("version >= 1", name="ck_open_tabs_version"),
        # Paid means exactly one sale; a cancellation always says why; open has no close.
        sa.CheckConstraint("(status = 'paid') = (sale_order_id IS NOT NULL)",
                           name="ck_open_tabs_paid_sale"),
        sa.CheckConstraint(
            "status <> 'cancelled' OR coalesce(length(btrim(cancel_reason)), 0) > 0",
            name="ck_open_tabs_cancel_reason",
        ),
        sa.CheckConstraint("(status = 'open') = (closed_at IS NULL)", name="ck_open_tabs_closed"),
    )
    # One open tab per table.
    op.create_index("uq_open_tabs_open_table", "open_tabs", ["tenant_id", "table_id"],
                    unique=True, postgresql_where=sa.text("status = 'open'"))
    _secure(
        "open_tabs",
        "GRANT SELECT, INSERT ON open_tabs TO kova_app; "
        "GRANT UPDATE (table_id, status, version, closed_at, closed_by_user_id, sale_order_id, "
        "cancel_reason, updated_at) ON open_tabs TO kova_app;",
    )

    op.create_table(
        "open_tab_items",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("tenant_id", sa.Uuid(), nullable=False, index=True),
        sa.Column("branch_id", sa.Uuid(), nullable=False, index=True),
        sa.Column("tab_id", sa.Uuid(), nullable=False, index=True),
        sa.Column("product_id", sa.Uuid(), nullable=False),
        sa.Column("product_name", sa.String(160), nullable=False),
        sa.Column("quantity", sa.Integer(), nullable=False),
        sa.Column("unit_price_amount", sa.Numeric(12, 2), nullable=False),
        sa.Column("line_total_amount", sa.Numeric(12, 2), nullable=False),
        # Snapshots of the chosen options, as the sale will record them.
        sa.Column("modifiers", postgresql.JSONB(), nullable=False,
                  server_default=sa.text("'[]'::jsonb")),
        sa.Column("note", sa.String(140), nullable=True),
        # NULL: not yet sent to preparation.
        sa.Column("round_number", sa.Integer(), nullable=True),
        sa.Column("status", sa.String(16), nullable=False, server_default="active"),
        sa.Column("added_by_user_id", sa.Uuid(), nullable=False),
        sa.Column("added_at", sa.DateTime(timezone=True), nullable=False,
                  server_default=sa.func.now()),
        sa.Column("removed_by_user_id", sa.Uuid(), nullable=True),
        sa.Column("removed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("remove_reason", sa.String(200), nullable=True),
        sa.ForeignKeyConstraint(["tenant_id", "branch_id", "tab_id"],
                                ["open_tabs.tenant_id", "open_tabs.branch_id", "open_tabs.id"],
                                name="fk_open_tab_items_tab"),
        sa.ForeignKeyConstraint(["tenant_id", "product_id"], ["products.tenant_id", "products.id"],
                                name="fk_open_tab_items_product"),
        sa.CheckConstraint("quantity BETWEEN 1 AND 999", name="ck_open_tab_items_quantity"),
        sa.CheckConstraint("unit_price_amount >= 0 AND line_total_amount >= 0",
                           name="ck_open_tab_items_amounts"),
        sa.CheckConstraint("round_number IS NULL OR round_number > 0",
                           name="ck_open_tab_items_round"),
        sa.CheckConstraint("status IN ('active', 'removed')", name="ck_open_tab_items_status"),
        sa.CheckConstraint("(status = 'removed') = (removed_at IS NOT NULL)",
                           name="ck_open_tab_items_removed"),
        sa.CheckConstraint("jsonb_typeof(modifiers) = 'array'", name="ck_open_tab_items_modifiers"),
    )
    _secure(
        "open_tab_items",
        "GRANT SELECT, INSERT ON open_tab_items TO kova_app; "
        "GRANT UPDATE (round_number, status, removed_by_user_id, removed_at, remove_reason) "
        "ON open_tab_items TO kova_app;",
    )

    op.create_table(
        "tab_prep_tickets",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("tenant_id", sa.Uuid(), nullable=False, index=True),
        sa.Column("branch_id", sa.Uuid(), nullable=False, index=True),
        sa.Column("tab_id", sa.Uuid(), nullable=False),
        sa.Column("round_number", sa.Integer(), nullable=False),
        sa.Column("station_id", sa.Uuid(), nullable=False),
        sa.Column("number", sa.Integer(), nullable=False),
        sa.Column("local_date", sa.Date(), nullable=False),
        sa.Column("status", sa.String(16), nullable=False, server_default="received"),
        sa.Column("version", sa.Integer(), nullable=False, server_default="1"),
        sa.Column("received_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("preparing_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("ready_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("delivered_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("updated_by_user_id", sa.Uuid(), nullable=True),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False,
                  server_default=sa.func.now()),
        sa.ForeignKeyConstraint(["tenant_id", "branch_id", "tab_id"],
                                ["open_tabs.tenant_id", "open_tabs.branch_id", "open_tabs.id"],
                                name="fk_tab_prep_tickets_tab"),
        sa.ForeignKeyConstraint(["tenant_id", "station_id"],
                                ["prep_stations.tenant_id", "prep_stations.id"],
                                name="fk_tab_prep_tickets_station"),
        sa.UniqueConstraint("tab_id", "round_number", "station_id",
                            name="uq_tab_prep_tickets_round_station"),
        sa.CheckConstraint(
            "status IN ('received', 'preparing', 'ready', 'delivered', 'cancelled')",
            name="ck_tab_prep_tickets_status",
        ),
        sa.CheckConstraint("number > 0 AND round_number > 0", name="ck_tab_prep_tickets_number"),
    )
    op.create_index("ix_tab_prep_tickets_open", "tab_prep_tickets",
                    ["tenant_id", "branch_id", "status", "received_at"])
    _secure(
        "tab_prep_tickets",
        "GRANT SELECT, INSERT ON tab_prep_tickets TO kova_app; "
        "GRANT UPDATE (status, version, preparing_at, ready_at, delivered_at, "
        "updated_by_user_id, updated_at) ON tab_prep_tickets TO kova_app;",
    )


def downgrade():
    op.execute(
        "DO $$ BEGIN IF EXISTS (SELECT 1 FROM open_tabs) "
        "THEN RAISE EXCEPTION 'Cannot downgrade recorded table tabs'; "
        "END IF; END $$;"
    )
    op.drop_index("ix_tab_prep_tickets_open", table_name="tab_prep_tickets")
    op.drop_table("tab_prep_tickets")
    op.drop_table("open_tab_items")
    op.drop_index("uq_open_tabs_open_table", table_name="open_tabs")
    op.drop_table("open_tabs")
    op.drop_index("uq_dining_tables_active_name", table_name="dining_tables")
    op.drop_table("dining_tables")
