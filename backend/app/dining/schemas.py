from datetime import datetime
from decimal import Decimal
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.inventory.lot_schemas import LotAllocation
from app.orders.schemas import OrderResponse, PaymentCreate
from app.shared.validation import StrictModel, reject_html


def _clean(value: str | None, message: str) -> str | None:
    if value is None:
        return None
    value = reject_html(value.strip())
    if not value:
        raise ValueError(message)
    return value


class TableCreate(StrictModel):
    name: str = Field(min_length=1, max_length=40)

    @field_validator("name")
    @classmethod
    def clean_name(cls, value: str) -> str:
        return _clean(value, "Escribe el nombre de la mesa")


class TableUpdate(StrictModel):
    name: str | None = Field(default=None, min_length=1, max_length=40)
    position: int | None = Field(default=None, ge=0, le=1000)
    is_active: bool | None = None

    @field_validator("name")
    @classmethod
    def clean_name(cls, value: str | None) -> str | None:
        return _clean(value, "Escribe el nombre de la mesa")


class TableResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    name: str
    position: int
    is_active: bool


class Versioned(StrictModel):
    version: int = Field(gt=0)


class TabOpen(StrictModel):
    table_id: UUID


class TabItemCreate(StrictModel):
    product_id: UUID
    quantity: int = Field(ge=1, le=999)
    modifier_option_ids: list[UUID] = Field(default_factory=list, max_length=20)
    note: str | None = Field(default=None, max_length=140)

    @field_validator("note")
    @classmethod
    def clean_note(cls, value: str | None) -> str | None:
        if value is None:
            return None
        value = reject_html(value.strip())
        return value or None


class TabItemsAdd(Versioned):
    items: list[TabItemCreate] = Field(min_length=1, max_length=50)


class TabItemRemove(Versioned):
    reason: str | None = Field(default=None, max_length=200)

    @field_validator("reason")
    @classmethod
    def clean_reason(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return reject_html(value.strip()) or None


class TabMove(Versioned):
    table_id: UUID


class TabCancel(Versioned):
    reason: str | None = Field(default=None, max_length=200)

    @field_validator("reason")
    @classmethod
    def clean_reason(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return reject_html(value.strip()) or None


class TabItemGroup(StrictModel):
    item_id: UUID
    split_group: int = Field(ge=1, le=20)
    quantity: int = Field(gt=0, le=999)


class TabCheckout(Versioned):
    payments: list[PaymentCreate] = Field(min_length=1, max_length=20)
    # Split bill: which person takes how many units of each item (all units, or omitted).
    item_groups: list[TabItemGroup] | None = Field(default=None, max_length=400)
    # Lot-tracked products: the lots to sell; omitted, the first to expire are used.
    lot_allocations: dict[UUID, list[LotAllocation]] | None = Field(default=None, max_length=200)


class TabModifier(BaseModel):
    modifier_group_name: str
    modifier_option_name: str
    price_delta_amount: Decimal


class TabItemResponse(BaseModel):
    id: UUID
    product_id: UUID
    product_name: str
    quantity: int
    unit_price_amount: Decimal
    line_total_amount: Decimal
    modifiers: list[TabModifier]
    note: str | None
    # NULL: not sent to preparation yet.
    round_number: int | None
    added_at: datetime


class TabResponse(BaseModel):
    id: UUID
    table_id: UUID
    table_name: str
    status: Literal["open", "paid", "cancelled"]
    version: int
    opened_at: datetime
    closed_at: datetime | None
    sale_order_id: UUID | None
    items: list[TabItemResponse]
    total_amount: Decimal
    unsent_count: int
    # Rounds still in preparation, and those ready to take to the table.
    preparing_count: int
    ready_count: int


class FloorTable(BaseModel):
    id: UUID
    name: str
    position: int
    tab: TabResponse | None


class FloorResponse(BaseModel):
    tables: list[FloorTable]
    generated_at: datetime


class TabCheckoutResponse(BaseModel):
    tab: TabResponse
    sale_order: OrderResponse
