"""Config flow for the Inkbird Thermometer integration."""

from __future__ import annotations

from typing import Any

import voluptuous as vol

from homeassistant.components.bluetooth import (
    BluetoothServiceInfoBleak,
    async_discovered_service_info,
)
from homeassistant.config_entries import ConfigFlow, ConfigFlowResult
from homeassistant.const import CONF_ADDRESS

from .const import (
    CONF_MODEL,
    DOMAIN,
    LOCAL_NAME_ALT,
    LOCAL_NAMES,
    SERVICE_UUID,
    model_from_name,
)


def _is_supported(info: BluetoothServiceInfoBleak) -> bool:
    """INT-11I-B, INT-11I-B-P, ISVT-11-B by name; INKBIRD only with ff00."""
    name = info.name or ""
    if name.startswith(LOCAL_NAMES):
        return True
    return name == LOCAL_NAME_ALT and SERVICE_UUID in info.service_uuids


def _entry_data(address: str, name: str) -> dict[str, str]:
    """Entry data: address, and the model if the name tells it."""
    data = {CONF_ADDRESS: address}
    if (model := model_from_name(name)) is not None:
        data[CONF_MODEL] = model
    return data


class InkbirdConfigFlow(ConfigFlow, domain=DOMAIN):
    """Handle a config flow for the Inkbird Thermometer integration."""

    VERSION = 1

    def __init__(self) -> None:
        """Initialize the flow."""
        self._discovery_info: BluetoothServiceInfoBleak | None = None
        self._discovered: dict[str, str] = {}

    async def async_step_bluetooth(
        self, discovery_info: BluetoothServiceInfoBleak
    ) -> ConfigFlowResult:
        """Handle a Bluetooth discovery."""
        await self.async_set_unique_id(discovery_info.address)
        self._abort_if_unique_id_configured()
        if not _is_supported(discovery_info):
            return self.async_abort(reason="not_supported")
        self._discovery_info = discovery_info
        self.context["title_placeholders"] = {"name": discovery_info.name}
        return await self.async_step_bluetooth_confirm()

    async def async_step_bluetooth_confirm(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Confirm a discovered device."""
        assert self._discovery_info is not None
        name = self._discovery_info.name or self._discovery_info.address
        if user_input is not None:
            return self.async_create_entry(
                title=name, data=_entry_data(self._discovery_info.address, name)
            )
        self._set_confirm_only()
        return self.async_show_form(
            step_id="bluetooth_confirm", description_placeholders={"name": name}
        )

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Let the user pick a discovered thermometer."""
        if user_input is not None:
            address: str = user_input[CONF_ADDRESS]
            await self.async_set_unique_id(address, raise_on_progress=False)
            self._abort_if_unique_id_configured()
            name = self._discovered.get(address, address)
            return self.async_create_entry(title=name, data=_entry_data(address, name))

        current = self._async_current_ids(include_ignore=False)
        for info in async_discovered_service_info(self.hass, connectable=True):
            if info.address in current or info.address in self._discovered:
                continue
            if _is_supported(info):
                self._discovered[info.address] = info.name or info.address

        if not self._discovered:
            return self.async_abort(reason="no_devices_found")

        return self.async_show_form(
            step_id="user",
            data_schema=vol.Schema(
                {
                    vol.Required(CONF_ADDRESS): vol.In(
                        {
                            addr: f"{name} ({addr})"
                            for addr, name in self._discovered.items()
                        }
                    )
                }
            ),
        )
