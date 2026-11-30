"""Quick cashier PIN: trusted counter devices and a personal PIN per member (ADR-048).

- `pos_devices`: a device an owner or manager enabled with their password. Its
  random token lives only in an HttpOnly cookie; the server keeps its hash.
- `staff_pins`: each member's own PIN (bcrypt over a server-peppered HMAC) and the
  short name shown on the switch screen, with a failure counter and lockout.
- `sessions.auth_method = 'pin'` marks a session opened with a PIN; NULL keeps the
  previous meaning (password). `pos_device_id` ties it to the device that opened it.

Additive for the previous app version: it never reads the new columns or tables.
Downgrade revokes PIN sessions first so none outlives the column that restricts it.
"""

import sqlalchemy as sa

from alembic import op

revision = "0120_quick_cashier_pin"
down_revision = "0119_dining_tabs"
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


def upgrade():
    op.create_table(
        "pos_devices",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("tenant_id", sa.Uuid(), sa.ForeignKey("tenants.id", ondelete="CASCADE"),
                  nullable=False, index=True),
        sa.Column("name", sa.String(60), nullable=False),
        sa.Column("token_hash", sa.String(64), nullable=False, unique=True),
        sa.Column("enabled_by_user_id", sa.Uuid(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False,
                  server_default=sa.func.now()),
        sa.Column("last_used_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("revoked_by_user_id", sa.Uuid(), nullable=True),
        sa.CheckConstraint("length(btrim(name)) > 0", name="ck_pos_devices_name"),
    )
    _secure(
        "pos_devices",
        "GRANT SELECT, INSERT ON pos_devices TO kova_app; "
        "GRANT UPDATE (last_used_at, revoked_at, revoked_by_user_id) ON pos_devices TO kova_app;",
    )

    op.create_table(
        "staff_pins",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("tenant_id", sa.Uuid(), sa.ForeignKey("tenants.id", ondelete="CASCADE"),
                  nullable=False, index=True),
        sa.Column("membership_id", sa.Uuid(),
                  sa.ForeignKey("memberships.id", ondelete="CASCADE"), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("display_name", sa.String(30), nullable=False),
        sa.Column("pin_hash", sa.String(255), nullable=False),
        sa.Column("failed_attempts", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("locked_until", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False,
                  server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False,
                  server_default=sa.func.now()),
        sa.UniqueConstraint("membership_id", name="uq_staff_pins_membership"),
        sa.CheckConstraint("length(btrim(display_name)) > 0", name="ck_staff_pins_name"),
        sa.CheckConstraint("failed_attempts >= 0", name="ck_staff_pins_attempts"),
    )
    op.create_index("uq_staff_pins_display_name", "staff_pins",
                    ["tenant_id", sa.text("lower(display_name)")], unique=True)
    _secure(
        "staff_pins",
        "GRANT SELECT, INSERT, DELETE ON staff_pins TO kova_app; "
        "GRANT UPDATE (display_name, pin_hash, failed_attempts, locked_until, updated_at) "
        "ON staff_pins TO kova_app;",
    )

    op.add_column("sessions", sa.Column("auth_method", sa.String(16), nullable=True))
    op.add_column("sessions", sa.Column("pos_device_id", sa.Uuid(), nullable=True))
    op.create_check_constraint(
        "ck_sessions_auth_method", "sessions",
        "auth_method IS NULL OR (auth_method = 'pin' AND pos_device_id IS NOT NULL)",
    )
    op.create_index("ix_sessions_pos_device", "sessions", ["pos_device_id"],
                    postgresql_where=sa.text("pos_device_id IS NOT NULL"))


def downgrade():
    # The previous version cannot tell a PIN session from a password one, so it
    # would lift the admin restriction: end every PIN session before dropping it.
    op.execute("UPDATE sessions SET revoked_at = now() "
               "WHERE auth_method = 'pin' AND revoked_at IS NULL")
    op.drop_index("ix_sessions_pos_device", table_name="sessions")
    op.drop_constraint("ck_sessions_auth_method", "sessions", type_="check")
    op.drop_column("sessions", "pos_device_id")
    op.drop_column("sessions", "auth_method")
    op.drop_index("uq_staff_pins_display_name", table_name="staff_pins")
    op.drop_table("staff_pins")
    op.drop_table("pos_devices")
