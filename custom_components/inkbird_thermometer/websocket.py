"""Websocket API for the cook card."""

from __future__ import annotations

from typing import Any

import voluptuous as vol

from homeassistant.components import websocket_api
from homeassistant.config_entries import ConfigEntryState
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import device_registry as dr, entity_registry as er
from homeassistant.helpers.dispatcher import async_dispatcher_connect

from . import presets
from .const import DOMAIN, recent_signal
from .coordinator import InkbirdConfigEntry


@callback
def async_register_websocket(hass: HomeAssistant) -> None:
    """Register the commands (once, from async_setup)."""
    websocket_api.async_register_command(hass, ws_presets)
    websocket_api.async_register_command(hass, ws_session)
    websocket_api.async_register_command(hass, ws_recent)


@websocket_api.websocket_command({vol.Required("type"): f"{DOMAIN}/presets"})
@callback
def ws_presets(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """The app's food/doneness table (German and English names, deg C/F)."""
    connection.send_result(msg["id"], presets.as_dict())


@callback
def _resolve_entry(
    hass: HomeAssistant, msg: dict[str, Any]
) -> InkbirdConfigEntry | None:
    """Loaded entry for a device_id / entity_id (or the only one)."""
    entries = hass.config_entries.async_loaded_entries(DOMAIN)
    device_id = msg.get("device_id")
    if entity_id := msg.get("entity_id"):
        entity = er.async_get(hass).async_get(entity_id)
        if entity is None:
            return None
        entries = [e for e in entries if e.entry_id == entity.config_entry_id]
    if device_id:
        device = dr.async_get(hass).async_get(device_id)
        if device is None:
            return None
        # HA 2026.11+ has a single config_entry_id (config_entries is
        # deprecated there, except on restored composite devices); older
        # versions only have config_entries.
        entry_id = getattr(device, "config_entry_id", None)
        if entry_id is None or getattr(device, "is_composite_device", False):
            device_entries = set(device.config_entries)
        else:
            device_entries = {entry_id}
        entries = [e for e in entries if e.entry_id in device_entries]
    elif not entity_id and len(entries) != 1:
        return None
    return entries[0] if entries else None


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/session",
        vol.Optional("device_id"): str,
        vol.Optional("entity_id"): str,
    }
)
@callback
def ws_session(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """The running cooking session (None when nothing cooks) and the last
    custom settings (deg C, None before the first custom cook)."""
    if (entry := _resolve_entry(hass, msg)) is None:
        connection.send_error(
            msg["id"],
            websocket_api.ERR_NOT_FOUND,
            "No loaded Inkbird thermometer matches; pass device_id or entity_id",
        )
        return
    coordinator = entry.runtime_data
    session = coordinator.session
    connection.send_result(
        msg["id"],
        {
            "entry_id": entry.entry_id,
            "session": None if session is None else session.as_dict(),
            "custom": coordinator.custom_settings,
        },
    )


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/recent",
        vol.Required("entry_id"): str,
        vol.Optional("subscribe", default=False): bool,
    }
)
@callback
def ws_recent(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """The last distinct starts (newest first). With ``subscribe`` the same
    payload follows now and after every change, as events."""
    entry = hass.config_entries.async_get_entry(msg["entry_id"])
    if (
        entry is None
        or entry.domain != DOMAIN
        or entry.state is not ConfigEntryState.LOADED
    ):
        connection.send_error(
            msg["id"],
            websocket_api.ERR_NOT_FOUND,
            "No loaded Inkbird thermometer has this entry_id",
        )
        return
    coordinator = entry.runtime_data
    entry_id = entry.entry_id

    def _payload(recent: list[dict[str, Any]]) -> dict[str, Any]:
        return {"entry_id": entry_id, "recent": recent}

    if not msg["subscribe"]:
        connection.send_result(msg["id"], _payload(list(coordinator.recent)))
        return

    @callback
    def _changed(recent: list[dict[str, Any]]) -> None:
        connection.send_message(
            websocket_api.event_message(msg["id"], _payload(recent))
        )

    # Per entry, not per coordinator: survives a reload of the entry.
    connection.subscriptions[msg["id"]] = async_dispatcher_connect(
        hass, recent_signal(entry_id), _changed
    )
    connection.send_result(msg["id"])
    _changed(list(coordinator.recent))
