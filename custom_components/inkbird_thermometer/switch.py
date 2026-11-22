"""Sound switch for the Inkbird INT-11I-B."""

from __future__ import annotations

from typing import Any

from homeassistant.components.switch import SwitchEntity, SwitchEntityDescription
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .coordinator import InkbirdConfigEntry
from .entity import InkbirdEntity

PARALLEL_UPDATES = 1

SOUND = SwitchEntityDescription(
    key="sound",
    translation_key="sound",
    entity_category=EntityCategory.CONFIG,
)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: InkbirdConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Set up the switch."""
    async_add_entities([InkbirdSoundSwitch(entry.runtime_data, SOUND)])


class InkbirdSoundSwitch(InkbirdEntity, SwitchEntity):
    """Buzzer of the station; state as re-read from the device."""

    @property
    def is_on(self) -> bool | None:
        """Return True if the buzzer is on."""
        return self.coordinator.data.sound

    async def async_turn_on(self, **kwargs: Any) -> None:
        """Switch the buzzer on."""
        await self.coordinator.async_set_sound(True)

    async def async_turn_off(self, **kwargs: Any) -> None:
        """Mute the buzzer."""
        await self.coordinator.async_set_sound(False)
