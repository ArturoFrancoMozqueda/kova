from datetime import datetime
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.shared.validation import StrictModel, reject_html


class PinSet(StrictModel):
    pin: str = Field(min_length=4, max_length=6)
    display_name: str = Field(min_length=1, max_length=30)

    @field_validator("display_name")
    @classmethod
    def clean_name(cls, value: str) -> str:
        value = reject_html(" ".join(value.split()))
        if not value:
            raise ValueError("Escribe el nombre que verá tu equipo")
        return value


class PinStatus(BaseModel):
    has_pin: bool
    display_name: str | None


class DeviceEnable(StrictModel):
    name: str = Field(min_length=1, max_length=60)

    @field_validator("name")
    @classmethod
    def clean_name(cls, value: str) -> str:
        value = reject_html(" ".join(value.split()))
        if not value:
            raise ValueError("Escribe un nombre para este dispositivo")
        return value


class DeviceResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    name: str
    created_at: datetime
    last_used_at: datetime | None


class SwitchPerson(BaseModel):
    membership_id: UUID
    display_name: str
    role: str
    locked: bool


class SwitchPeople(BaseModel):
    tenant_name: str
    device_name: str
    people: list[SwitchPerson]


class PinLogin(StrictModel):
    membership_id: UUID
    pin: str = Field(min_length=1, max_length=12)
