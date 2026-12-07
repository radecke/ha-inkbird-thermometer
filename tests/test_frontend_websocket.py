"""Error and edge branches of the card resource, the websocket API and the flow."""

from __future__ import annotations

import logging
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest

pytest.importorskip("pytest_homeassistant_custom_component")

from conftest import ADDR
from test_integration import MILLIS, TEMP, _setup, service_info

from custom_components.inkbird_thermometer import (
    coordinator as coord_mod,
    frontend,
    websocket,
)
from custom_components.inkbird_thermometer.const import CARD_URL, DOMAIN
from homeassistant.config_entries import SOURCE_USER
from homeassistant.core import HomeAssistant
from homeassistant.data_entry_flow import FlowResultType

@pytest.fixture
def clock():
    """The clock of the auth test vector (as in test_integration)."""
    with patch.object(coord_mod.time, "time_ns", return_value=MILLIS * 1_000_000):
        yield


URL = f"{CARD_URL}?v=1.2.3"


def _resources(items: list[dict] | None = None) -> SimpleNamespace:
    """Stand-in for the Lovelace resource collection."""
    return SimpleNamespace(
        loaded=True,
        async_items=lambda: list(items or []),
        async_create_item=AsyncMock(),
        async_update_item=AsyncMock(),
        async_delete_item=AsyncMock(),
    )


# ------------------------------------------------------------ frontend


@pytest.mark.parametrize(
    "lovelace",
    [
        SimpleNamespace(resource_mode="yaml", resources=_resources()),
        {"mode": "yaml", "resources": None},
    ],
)
async def test_yaml_mode_asks_for_a_manual_resource(
    hass: HomeAssistant, caplog, lovelace
) -> None:
    caplog.set_level(logging.INFO, logger=frontend.__name__)
    hass.data["lovelace"] = lovelace
    await frontend._async_ensure_resource(hass, URL)
    assert "YAML mode" in caplog.text and URL in caplog.text
    if not isinstance(lovelace, dict):
        lovelace.resources.async_create_item.assert_not_awaited()


async def test_older_home_assistant_lovelace_dict(hass: HomeAssistant) -> None:
    """Storage mode in the dict layout of older Home Assistant versions."""
    resources = _resources()
    hass.data["lovelace"] = {"mode": "storage", "resources": resources}
    await frontend._async_ensure_resource(hass, URL)
    resources.async_create_item.assert_awaited_once_with(
        {"res_type": "module", "url": URL}
    )


async def test_resource_collection_is_loaded_first(hass: HomeAssistant) -> None:
    resources = _resources()
    resources.loaded = False
    resources.async_load = AsyncMock()
    hass.data["lovelace"] = SimpleNamespace(resource_mode="storage", resources=resources)
    await frontend._async_ensure_resource(hass, URL)
    resources.async_load.assert_awaited_once()
    resources.async_create_item.assert_awaited_once()


async def test_failure_to_register_only_warns(hass: HomeAssistant, caplog) -> None:
    with patch.object(
        frontend, "_async_ensure_resource", AsyncMock(side_effect=RuntimeError("boom"))
    ):
        await frontend.async_ensure_card_resource(hass)
    assert "Could not register the cook card" in caplog.text
    assert CARD_URL in caplog.text


async def test_remove_resource_deletes_only_ours(hass: HomeAssistant) -> None:
    resources = _resources(
        [
            {"id": "a", "url": f"{CARD_URL}?v=0.1"},
            {"id": "b", "url": "/other/card.js"},
        ]
    )
    hass.data["lovelace"] = SimpleNamespace(resource_mode="storage", resources=resources)
    await frontend.async_remove_resource(hass)
    resources.async_delete_item.assert_awaited_once_with("a")


async def test_remove_resource_without_storage_mode_does_nothing(
    hass: HomeAssistant,
) -> None:
    hass.data["lovelace"] = {"mode": "yaml", "resources": None}
    await frontend.async_remove_resource(hass)  # no error


async def test_failure_to_remove_only_warns(hass: HomeAssistant, caplog) -> None:
    resources = _resources([{"id": "a", "url": f"{CARD_URL}?v=0.1"}])
    resources.async_delete_item.side_effect = RuntimeError("boom")
    hass.data["lovelace"] = SimpleNamespace(resource_mode="storage", resources=resources)
    await frontend.async_remove_resource(hass)
    assert "Could not remove the cook card resource" in caplog.text


# ------------------------------------------------------------ websocket


async def _ws_error(ws, msg_id: int, **fields) -> str:
    await ws.send_json({"id": msg_id, "type": f"{DOMAIN}/session", **fields})
    msg = await ws.receive_json()
    assert not msg["success"]
    return msg["error"]["code"]


async def test_websocket_session_not_found_case(
    hass: HomeAssistant, hass_ws_client, entry, no_ble, clock
) -> None:
    await _setup(hass, entry)
    ws = await hass_ws_client(hass)
    # An entity id that is not in the registry.
    assert await _ws_error(ws, 1, entity_id="sensor.nope") == "not_found"


async def test_websocket_session_needs_a_target_with_several_entries(
    hass: HomeAssistant, hass_ws_client, entry, no_ble, clock
) -> None:
    from pytest_homeassistant_custom_component.common import MockConfigEntry

    await _setup(hass, entry)
    other = MockConfigEntry(
        domain=DOMAIN, unique_id="AA:BB:CC:DD:EE:00", data={"address": "AA:BB:CC:DD:EE:00"}
    )
    other.add_to_hass(hass)
    assert await hass.config_entries.async_setup(other.entry_id)
    await hass.async_block_till_done()
    ws = await hass_ws_client(hass)
    assert await _ws_error(ws, 1) == "not_found"
    # With an entity id the right entry is found.
    await ws.send_json({"id": 2, "type": f"{DOMAIN}/session", "entity_id": TEMP})
    msg = await ws.receive_json()
    assert msg["success"] and msg["result"]["entry_id"] == entry.entry_id


@pytest.mark.parametrize("composite", [True, False])
async def test_websocket_device_without_single_entry_id(
    hass: HomeAssistant, entry, no_ble, clock, composite: bool
) -> None:
    """Devices that only know ``config_entries`` (older HA, restored composite)."""
    await _setup(hass, entry)
    device = SimpleNamespace(
        config_entry_id=entry.entry_id if composite else None,
        is_composite_device=composite,
        config_entries={entry.entry_id},
    )
    with patch(
        "custom_components.inkbird_thermometer.websocket.dr.async_get"
    ) as registry:
        registry.return_value.async_get.return_value = device
        found = websocket._resolve_entry(hass, {"device_id": "any"})
        assert found is entry
        device.config_entries = {"other"}
        assert websocket._resolve_entry(hass, {"device_id": "any"}) is None
        registry.return_value.async_get.return_value = None
        assert websocket._resolve_entry(hass, {"device_id": "any"}) is None


# ------------------------------------------------------------ config flow


async def test_user_step_skips_configured_and_repeated_addresses(
    hass: HomeAssistant, entry
) -> None:
    other = "11:22:33:44:55:66"
    infos = [
        service_info("INT-11I-B", address=ADDR),  # already configured
        service_info("INT-11I-B", address=other),
        service_info("INT-11I-B", address=other),  # listed twice
    ]
    with patch(
        f"custom_components.{DOMAIN}.config_flow.async_discovered_service_info",
        return_value=infos,
    ):
        result = await hass.config_entries.flow.async_init(
            DOMAIN, context={"source": SOURCE_USER}
        )
    assert result["type"] is FlowResultType.FORM
    offered = result["data_schema"].schema["address"].container
    assert list(offered) == [other]
