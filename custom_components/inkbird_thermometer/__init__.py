"""The Inkbird Thermometer integration (INT-11I-B and same-protocol models)."""

from __future__ import annotations

from homeassistant.config_entries import SOURCE_IGNORE
from homeassistant.const import CONF_ADDRESS, Platform
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import config_validation as cv, entity_registry as er
from homeassistant.helpers.storage import Store
from homeassistant.helpers.typing import ConfigType

from .const import (
    DOMAIN,
    HISTORY_STORAGE_VERSION,
    RECENT_STORAGE_VERSION,
    SESSION_STORAGE_VERSION,
    history_storage_key,
    recent_storage_key,
    session_storage_key,
)
from .coordinator import InkbirdConfigEntry, InkbirdCoordinator
from .frontend import (
    async_register_card,
    async_remove_resource,
    async_schedule_card_resource,
)
from .services import async_setup_services
from .websocket import async_register_websocket

PLATFORMS: list[Platform] = [
    Platform.BINARY_SENSOR,
    Platform.BUTTON,
    Platform.EVENT,
    Platform.NUMBER,
    Platform.SELECT,
    Platform.SENSOR,
    Platform.SWITCH,
    Platform.TEXT,
]

CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    """Register the services, the websocket API and the cook card."""
    async_setup_services(hass)
    async_register_websocket(hass)
    await async_register_card(hass)
    return True


@callback
def _remove_pre_alarm_select(hass: HomeAssistant, address: str) -> None:
    """Drop the pre-alarm select of 0.5 (replaced by number.pre_alarm)."""
    registry = er.async_get(hass)
    if entity_id := registry.async_get_entity_id(
        Platform.SELECT, DOMAIN, f"{address}_pre_alarm"
    ):
        registry.async_remove(entity_id)


async def async_setup_entry(hass: HomeAssistant, entry: InkbirdConfigEntry) -> bool:
    """Set up an Inkbird thermometer from a config entry."""
    _remove_pre_alarm_select(hass, entry.data[CONF_ADDRESS])
    coordinator = InkbirdCoordinator(hass, entry, entry.data[CONF_ADDRESS])
    await coordinator.async_load_session()
    entry.runtime_data = coordinator
    # The card resource again (idempotent): brings back a deleted one.
    async_schedule_card_resource(hass)
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    # Start listening only after the entities exist so the first connect is seen.
    entry.async_on_unload(coordinator.async_start())
    return True


async def async_unload_entry(hass: HomeAssistant, entry: InkbirdConfigEntry) -> bool:
    """Unload a config entry and disconnect from the thermometer."""
    unloaded = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    if unloaded:
        await entry.runtime_data.async_shutdown()
    return unloaded


async def async_remove_entry(hass: HomeAssistant, entry: InkbirdConfigEntry) -> None:
    """Delete the stored cooking session, cook history and recent starts.

    The last entry (ignored discoveries do not count) also takes the cook
    card's Lovelace resource with it.
    """
    await Store(
        hass, SESSION_STORAGE_VERSION, session_storage_key(entry.entry_id)
    ).async_remove()
    await Store(
        hass, HISTORY_STORAGE_VERSION, history_storage_key(entry.entry_id)
    ).async_remove()
    await Store(
        hass, RECENT_STORAGE_VERSION, recent_storage_key(entry.entry_id)
    ).async_remove()
    if not any(
        other.entry_id != entry.entry_id and other.source != SOURCE_IGNORE
        for other in hass.config_entries.async_entries(DOMAIN)
    ):
        await async_remove_resource(hass)
