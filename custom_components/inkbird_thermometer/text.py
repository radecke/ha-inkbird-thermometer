"""Device name text entity for the Inkbird INT-11I-B."""

from __future__ import annotations

from homeassistant.components.text import TextEntity, TextEntityDescription
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .coordinator import InkbirdConfigEntry
from .entity import InkbirdEntity
from .protocol import NAME_MAX_BYTES

PARALLEL_UPDATES = 1

DEVICE_NAME = TextEntityDescription(
    key="device_name",
    translation_key="device_name",
    entity_category=EntityCategory.CONFIG,
    native_min=1,
    # Limit in UTF-8 bytes; checked again on set (umlauts take 2 bytes).
    native_max=NAME_MAX_BYTES,
)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: InkbirdConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Set up the text entity."""
    async_add_entities([InkbirdNameText(entry.runtime_data, DEVICE_NAME)])


class InkbirdNameText(InkbirdEntity, TextEntity):
    """Name stored on the thermometer (shown by the Inkbird app)."""

    @property
    def native_value(self) -> str | None:
        """Name the device last reported."""
        return self.coordinator.data.name

    async def async_set_value(self, value: str) -> None:
        """Send the new name."""
        await self.coordinator.async_set_name(value)
