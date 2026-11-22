"""Selects for the Inkbird INT-11I-B: alarm mode, pre-alarm, unit, display."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from homeassistant.components.select import SelectEntity, SelectEntityDescription
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .coordinator import (
    ALARM_MODES,
    InkbirdConfigEntry,
    InkbirdCoordinator,
    InkbirdData,
)
from .entity import InkbirdEntity
from .protocol import DISPLAY_OFF_SECONDS, PRE_ALARM_F

PARALLEL_UPDATES = 1

# Pre-alarm option (deg C) -> deg F delta on the wire.
PRE_ALARM_OPTIONS: dict[str, int] = {
    "off" if c == 0 else str(c): f for c, f in PRE_ALARM_F.items()
}
UNIT_OPTIONS: dict[str, bool] = {"celsius": False, "fahrenheit": True}


def _key_for[T](mapping: dict[str, T], value: T | None) -> str | None:
    if value is None:
        return None
    return next((key for key, item in mapping.items() if item == value), None)


@dataclass(frozen=True, kw_only=True)
class InkbirdSelectEntityDescription(SelectEntityDescription):
    """Select backed by a device value."""

    current_fn: Callable[[InkbirdData], str | None]
    select_fn: Callable[[InkbirdCoordinator, str], Awaitable[None]]


SELECTS: tuple[InkbirdSelectEntityDescription, ...] = (
    InkbirdSelectEntityDescription(
        key="alarm_mode",
        translation_key="alarm_mode",
        options=list(ALARM_MODES),
        current_fn=lambda d: _key_for(ALARM_MODES, d.target_mode),
        select_fn=lambda c, o: c.async_set_alarm_mode(o),
    ),
    InkbirdSelectEntityDescription(
        key="pre_alarm",
        translation_key="pre_alarm",
        options=list(PRE_ALARM_OPTIONS),
        current_fn=lambda d: _key_for(PRE_ALARM_OPTIONS, d.pre_alarm_f),
        select_fn=lambda c, o: c.async_set_pre_alarm(PRE_ALARM_OPTIONS[o]),
    ),
    InkbirdSelectEntityDescription(
        key="display_unit",
        translation_key="display_unit",
        options=list(UNIT_OPTIONS),
        entity_category=EntityCategory.CONFIG,
        current_fn=lambda d: (
            None if d.unit is None else ("fahrenheit" if d.unit == "F" else "celsius")
        ),
        select_fn=lambda c, o: c.async_set_unit(UNIT_OPTIONS[o]),
    ),
    InkbirdSelectEntityDescription(
        key="display_off_time",
        translation_key="display_off_time",
        options=[str(s) for s in DISPLAY_OFF_SECONDS],
        entity_category=EntityCategory.CONFIG,
        current_fn=lambda d: (
            str(d.display_off) if d.display_off in DISPLAY_OFF_SECONDS else None
        ),
        select_fn=lambda c, o: c.async_set_display_off(int(o)),
    ),
)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: InkbirdConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Set up the selects."""
    async_add_entities(
        InkbirdSelect(entry.runtime_data, description) for description in SELECTS
    )


class InkbirdSelect(InkbirdEntity, SelectEntity):
    """Option read from the device; changes follow the device's answer."""

    entity_description: InkbirdSelectEntityDescription

    @property
    def current_option(self) -> str | None:
        """Option the device last reported."""
        return self.entity_description.current_fn(self.coordinator.data)

    async def async_select_option(self, option: str) -> None:
        """Send the option."""
        await self.entity_description.select_fn(self.coordinator, option)
