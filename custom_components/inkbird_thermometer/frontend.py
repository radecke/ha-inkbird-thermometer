"""Serve the cook card and register it as a Lovelace resource."""

from __future__ import annotations

import asyncio
import logging
from pathlib import Path
from typing import Any

from homeassistant.components.http import StaticPathConfig
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.start import async_at_started
from homeassistant.loader import async_get_integration

from .const import CARD_FILENAME, CARD_URL, DOMAIN

_LOGGER = logging.getLogger(__name__)

# Card URL of the versions before the rename (domain inkbird_int11ib).
OLD_CARD_URL_PREFIX = "/inkbird_int11ib/"
# hass.data key of the lock that serializes the resource updates.
_LOCK_KEY = f"{DOMAIN}_card_resource_lock"


async def async_register_card(hass: HomeAssistant) -> None:
    """Serve the card JS and add it to Lovelace resources (storage mode)."""
    await hass.http.async_register_static_paths(
        [
            StaticPathConfig(
                CARD_URL,
                str(Path(__file__).parent / "www" / CARD_FILENAME),
                cache_headers=False,
            )
        ]
    )
    async_schedule_card_resource(hass)


@callback
def async_schedule_card_resource(hass: HomeAssistant) -> None:
    """Ensure the Lovelace resource once Home Assistant has started (at once
    if it has). Called from setup and from every entry setup, so a deleted
    resource comes back; ensuring is idempotent."""
    async_at_started(hass, async_ensure_card_resource)


async def async_ensure_card_resource(hass: HomeAssistant) -> None:
    """Add or update our resource; one at a time (no duplicates)."""
    lock: asyncio.Lock = hass.data.setdefault(_LOCK_KEY, asyncio.Lock())
    async with lock:
        integration = await async_get_integration(hass, DOMAIN)
        url = f"{CARD_URL}?v={integration.version}"
        try:
            await _async_ensure_resource(hass, url)
        except Exception:
            _LOGGER.warning(
                "Could not register the cook card as a Lovelace resource; "
                "add %s (JavaScript module) manually",
                url,
                exc_info=True,
            )


async def _async_storage_resources(hass: HomeAssistant) -> tuple[Any, str | None]:
    """(Lovelace resource collection, reason) - the collection only in
    storage mode, else None and why (for the log)."""
    lovelace: Any = hass.data.get("lovelace")
    if lovelace is None:
        return None, "not loaded"
    if isinstance(lovelace, dict):  # older Home Assistant
        mode = lovelace.get("mode")
        resources = lovelace.get("resources")
    else:
        mode = getattr(lovelace, "resource_mode", getattr(lovelace, "mode", None))
        resources = getattr(lovelace, "resources", None)
    if mode != "storage" or resources is None:
        return None, "yaml"
    if not getattr(resources, "loaded", True):
        await resources.async_load()
        resources.loaded = True
    return resources, None


async def _async_ensure_resource(hass: HomeAssistant, url: str) -> None:
    """Add or update our resource; remove leftovers of the old domain."""
    resources, reason = await _async_storage_resources(hass)
    if resources is None:
        if reason == "not loaded":
            _LOGGER.info("Lovelace not loaded; add %s as a resource manually", url)
        else:
            _LOGGER.info(
                "Lovelace resources are in YAML mode; add this to your "
                "resources: url: %s, type: module",
                url,
            )
        return
    found = False
    for item in list(resources.async_items()):
        current: str = item.get("url", "")
        if current.startswith(OLD_CARD_URL_PREFIX):
            # Card of a version before the rename (inkbird_int11ib).
            await resources.async_delete_item(item["id"])
            _LOGGER.debug("Removed old Lovelace resource %s", current)
            continue
        if current.split("?", 1)[0] != CARD_URL or found:
            continue
        found = True
        if current != url:
            await resources.async_update_item(
                item["id"], {"res_type": "module", "url": url}
            )
            _LOGGER.debug("Updated Lovelace resource to %s", url)
    if not found:
        await resources.async_create_item({"res_type": "module", "url": url})
        _LOGGER.debug("Registered Lovelace resource %s", url)


async def async_remove_resource(hass: HomeAssistant) -> None:
    """Remove our Lovelace resource (last config entry removed)."""
    try:
        resources, _ = await _async_storage_resources(hass)
        if resources is None:
            return
        for item in list(resources.async_items()):
            if item.get("url", "").split("?", 1)[0] == CARD_URL:
                await resources.async_delete_item(item["id"])
                _LOGGER.debug("Removed Lovelace resource %s", item["url"])
    except Exception:
        _LOGGER.warning("Could not remove the cook card resource", exc_info=True)
