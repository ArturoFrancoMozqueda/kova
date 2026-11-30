"""Tables and their open tabs (ADR-047)."""

from datetime import UTC, date, datetime
from decimal import Decimal
from uuid import UUID, uuid4

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    Date,
    DateTime,
    ForeignKeyConstraint,
    Index,
    Integer,
    Numeric,
    String,
    UniqueConstraint,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from app.branches.scope import BranchScoped
from app.orm_metadata import Base


def _now() -> datetime:
    return datetime.now(UTC)


class DiningTable(BranchScoped, Base):
    """A table the business names (Mesa 1, Terraza 2); no floor plan."""

    __tablename__ = "dining_tables"
    __table_args__ = (
        ForeignKeyConstraint(["tenant_id", "branch_id"], ["branches.tenant_id", "branches.id"],
                             name="fk_dining_tables_branch"),
        UniqueConstraint("tenant_id", "branch_id", "id", name="uq_dining_tables_owner"),
        CheckConstraint("length(btrim(name)) > 0", name="ck_dining_tables_name"),
        Index("uq_dining_tables_active_name", "tenant_id", "branch_id", text("lower(name)"),
              unique=True, postgresql_where=text("is_active")),
    )

    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    tenant_id: Mapped[UUID] = mapped_column(nullable=False, index=True)
    name: Mapped[str] = mapped_column(String(40), nullable=False)
    position: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)


class OpenTab(BranchScoped, Base):
    """What a table has ordered until it pays (one sale) or is cancelled."""

    __tablename__ = "open_tabs"
    __table_args__ = (
        ForeignKeyConstraint(["tenant_id", "branch_id"], ["branches.tenant_id", "branches.id"],
                             name="fk_open_tabs_branch"),
        ForeignKeyConstraint(
            ["tenant_id", "branch_id", "table_id"],
            ["dining_tables.tenant_id", "dining_tables.branch_id", "dining_tables.id"],
            name="fk_open_tabs_table",
        ),
        ForeignKeyConstraint(
            ["tenant_id", "branch_id", "sale_order_id"],
            ["orders.tenant_id", "orders.branch_id", "orders.id"],
            name="fk_open_tabs_sale",
        ),
        UniqueConstraint("tenant_id", "branch_id", "id", name="uq_open_tabs_owner"),
        UniqueConstraint("sale_order_id", name="uq_open_tabs_sale"),
        CheckConstraint("status IN ('open', 'paid', 'cancelled')", name="ck_open_tabs_status"),
        CheckConstraint("version >= 1", name="ck_open_tabs_version"),
        CheckConstraint("(status = 'paid') = (sale_order_id IS NOT NULL)",
                        name="ck_open_tabs_paid_sale"),
        CheckConstraint(
            "status <> 'cancelled' OR coalesce(length(btrim(cancel_reason)), 0) > 0",
            name="ck_open_tabs_cancel_reason",
        ),
        CheckConstraint("(status = 'open') = (closed_at IS NULL)", name="ck_open_tabs_closed"),
        Index("uq_open_tabs_open_table", "tenant_id", "table_id", unique=True,
              postgresql_where=text("status = 'open'")),
    )

    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    tenant_id: Mapped[UUID] = mapped_column(nullable=False, index=True)
    table_id: Mapped[UUID] = mapped_column(nullable=False)
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="open")
    version: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    opened_by_user_id: Mapped[UUID] = mapped_column(nullable=False)
    opened_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)
    closed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    closed_by_user_id: Mapped[UUID | None] = mapped_column(nullable=True)
    sale_order_id: Mapped[UUID | None] = mapped_column(nullable=True)
    cancel_reason: Mapped[str | None] = mapped_column(String(200), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)


class OpenTabItem(BranchScoped, Base):
    """One ordered line; its price is frozen when it is added."""

    __tablename__ = "open_tab_items"
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "branch_id", "tab_id"],
            ["open_tabs.tenant_id", "open_tabs.branch_id", "open_tabs.id"],
            name="fk_open_tab_items_tab",
        ),
        ForeignKeyConstraint(["tenant_id", "product_id"], ["products.tenant_id", "products.id"],
                             name="fk_open_tab_items_product"),
        CheckConstraint("quantity BETWEEN 1 AND 999", name="ck_open_tab_items_quantity"),
        CheckConstraint("unit_price_amount >= 0 AND line_total_amount >= 0",
                        name="ck_open_tab_items_amounts"),
        CheckConstraint("round_number IS NULL OR round_number > 0",
                        name="ck_open_tab_items_round"),
        CheckConstraint("status IN ('active', 'removed')", name="ck_open_tab_items_status"),
        CheckConstraint("(status = 'removed') = (removed_at IS NOT NULL)",
                        name="ck_open_tab_items_removed"),
        CheckConstraint("jsonb_typeof(modifiers) = 'array'", name="ck_open_tab_items_modifiers"),
    )

    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    tenant_id: Mapped[UUID] = mapped_column(nullable=False, index=True)
    tab_id: Mapped[UUID] = mapped_column(nullable=False, index=True)
    product_id: Mapped[UUID] = mapped_column(nullable=False)
    product_name: Mapped[str] = mapped_column(String(160), nullable=False)
    quantity: Mapped[int] = mapped_column(Integer, nullable=False)
    unit_price_amount: Mapped[Decimal] = mapped_column(Numeric(12, 2), nullable=False)
    line_total_amount: Mapped[Decimal] = mapped_column(Numeric(12, 2), nullable=False)
    modifiers: Mapped[list] = mapped_column(JSONB, nullable=False, default=list)
    note: Mapped[str | None] = mapped_column(String(140), nullable=True)
    round_number: Mapped[int | None] = mapped_column(Integer, nullable=True)
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="active")
    added_by_user_id: Mapped[UUID] = mapped_column(nullable=False)
    added_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)
    removed_by_user_id: Mapped[UUID | None] = mapped_column(nullable=True)
    removed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    remove_reason: Mapped[str | None] = mapped_column(String(200), nullable=True)


class TabPrepTicket(BranchScoped, Base):
    """One station's work for one round of a tab; same flow as a counter ticket."""

    __tablename__ = "tab_prep_tickets"
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "branch_id", "tab_id"],
            ["open_tabs.tenant_id", "open_tabs.branch_id", "open_tabs.id"],
            name="fk_tab_prep_tickets_tab",
        ),
        ForeignKeyConstraint(["tenant_id", "station_id"],
                             ["prep_stations.tenant_id", "prep_stations.id"],
                             name="fk_tab_prep_tickets_station"),
        UniqueConstraint("tab_id", "round_number", "station_id",
                         name="uq_tab_prep_tickets_round_station"),
        CheckConstraint(
            "status IN ('received', 'preparing', 'ready', 'delivered', 'cancelled')",
            name="ck_tab_prep_tickets_status",
        ),
        CheckConstraint("number > 0 AND round_number > 0", name="ck_tab_prep_tickets_number"),
        Index("ix_tab_prep_tickets_open", "tenant_id", "branch_id", "status", "received_at"),
    )

    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    tenant_id: Mapped[UUID] = mapped_column(nullable=False, index=True)
    tab_id: Mapped[UUID] = mapped_column(nullable=False)
    round_number: Mapped[int] = mapped_column(Integer, nullable=False)
    station_id: Mapped[UUID] = mapped_column(nullable=False)
    number: Mapped[int] = mapped_column(Integer, nullable=False)
    local_date: Mapped[date] = mapped_column(Date, nullable=False)
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="received")
    version: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    received_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    preparing_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    ready_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    delivered_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    updated_by_user_id: Mapped[UUID | None] = mapped_column(nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)
