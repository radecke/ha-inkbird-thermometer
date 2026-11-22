"""Alarm event entity for the Inkbird INT-11I-B."""

from __future__ import annotations

from homeassistant.components.event import EventEntity, EventEntityDescription
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .const import EVENT_TYPES
from .coordinator import InkbirdConfigEntry
from .entity import InkbirdEntity

PARALLEL_UPDATES = 0

ALARM = EventEntityDescription(
    key="alarm",
    translation_key="alarm",
    event_types=list(EVENT_TYPES),
)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: InkbirdConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Set up the event entity."""
    async_add_entities([InkbirdAlarmEvent(entry.runtime_data, ALARM)])


class InkbirdAlarmEvent(InkbirdEntity, EventEntity):
    """Fires when a status bit rises (not for bits already set on connect)."""

    async def async_added_to_hass(self) -> None:
        """Listen for alarms."""
        await super().async_added_to_hass()
        self.async_on_remove(
            self.coordinator.async_add_alarm_listener(self._async_handle_alarm)
        )

    @callback
    def _async_handle_alarm(self, event_type: str) -> None:
        self._trigger_event(event_type)
        self.async_write_ha_state()
