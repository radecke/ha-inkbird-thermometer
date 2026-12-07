"""0.6.0: steak retired, free pre-alarm (number), recent starts."""

from __future__ import annotations

import asyncio
import gc
from typing import Any
import weakref
from unittest.mock import patch

import pytest
import voluptuous as vol

pytest.importorskip("pytest_homeassistant_custom_component")

from pytest_homeassistant_custom_component.common import MockConfigEntry
from test_integration import (
    ADDR,
    PRE_ALARM,
    MILLIS,
    _attach,
    _device_id,
    _set_number,
    _setup,
    _state,
)

from custom_components.inkbird_thermometer import coordinator as coord_mod, presets
from custom_components.inkbird_thermometer.const import (
    DOMAIN,
    RECENT_MAX,
    history_storage_key,
    recent_storage_key,
    session_storage_key,
)
from custom_components.inkbird_thermometer.protocol import (
    build_pre_alarm,
    pre_alarm_c_to_f,
    pre_alarm_f_to_c,
)
from custom_components.inkbird_thermometer.session import CookSession
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers import entity_registry as er
from homeassistant.util import dt as dt_util
from homeassistant.util.unit_system import US_CUSTOMARY_SYSTEM

FOOD = "sensor.int_11i_b_food"
DONENESS = "sensor.int_11i_b_doneness"
T0 = dt_util.parse_datetime("2026-11-22T17:00:00+00:00")


@pytest.fixture
def clock():
    """The clock of the auth test vector (as in test_integration)."""
    with patch.object(coord_mod.time, "time_ns", return_value=MILLIS * 1_000_000):
        yield


async def _start(hass: HomeAssistant, entry: MockConfigEntry, **data: Any) -> None:
    await hass.services.async_call(
        DOMAIN,
        "start_cook",
        {"device_id": _device_id(hass, entry), **data},
        blocking=True,
    )
    await hass.async_block_till_done()


def _stored(hass_storage, entry) -> list[dict[str, Any]]:
    return hass_storage[recent_storage_key(entry.entry_id)]["data"]["recent"]


# ------------------------------------------------------------ 1 · steak


async def test_start_cook_rejects_the_retired_steak(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    coord = await _setup(hass, entry)
    _, device = _attach(coord)
    written = len(device.written)
    with pytest.raises(ServiceValidationError) as err:
        await _start(hass, entry, food_index=8, doneness=2, target=54)
    assert err.value.translation_key == "food_retired"
    assert err.value.translation_placeholders == {"index": "8", "replacement": "1"}
    assert len(device.written) == written
    assert coord.session is None and coord.recent == []


async def test_device_food_byte_9_shows_beef(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    """A cook started in the Inkbird app as "steaks" (food byte 9)."""
    coord = await _setup(hass, entry)
    _, device = _attach(coord)
    # Target ack: probe 1, mode 0x10, 130 deg F, low slot, doneness byte 03, food 09.
    device.notify("09020110c832e02e0309")
    await hass.async_block_till_done()
    assert coord.session is not None and coord.session.food_index == 1
    assert _state(hass, FOOD) == "beef_steak"  # the app's beef, today's name
    assert _state(hass, DONENESS) == "medium_rare"
    assert coord.data.food == 9  # raw device value stays


def test_food_byte_9_and_options() -> None:
    assert presets.food_index_from_byte(9) == 1
    assert presets.food_index_from_byte(2) == 1
    assert presets.food_index_from_byte(27) == 26
    assert presets.food_index_from_byte(28) is None
    assert "steak" not in presets.FOOD_STATE_KEYS
    assert len(presets.FOOD_STATE_KEYS) == 58 + 2  # the list + ribs, shellfish
    # The app's table keeps the index: the wire byte of every later food is
    # unchanged.
    assert presets.LEGACY_FOOD_KEYS[8] == "steak"
    assert presets.LEGACY_FOOD_KEYS[9] == "beef_brisket"


async def test_sensor_food_options_without_steak(
    hass: HomeAssistant, entry, no_ble
) -> None:
    await _setup(hass, entry)
    options = hass.states.get(FOOD).attributes["options"]
    assert "steak" not in options and "beef" not in options
    assert "beef_steak" in options and "ribs" in options
    assert len(options) == 60


async def test_stored_session_with_steak_loads_as_beef(
    hass: HomeAssistant, entry, no_ble, hass_storage
) -> None:
    data = CookSession(
        started=T0,
        mode=16,
        target=54.4,
        low=None,
        start_temperature=20.0,
        food_index=1,
        doneness_index=2,
    ).as_dict()
    data["food_index"] = 8  # as 0.5 stored it
    hass_storage[session_storage_key(entry.entry_id)] = {
        "version": 1,
        "minor_version": 1,
        "key": session_storage_key(entry.entry_id),
        "data": {"session": data},
    }
    coord = await _setup(hass, entry)
    assert coord.session is not None and coord.session.food_index == 1
    assert _state(hass, FOOD) == "beef_steak"
    assert _state(hass, DONENESS) == "medium_rare"
    assert history_storage_key(entry.entry_id) not in hass_storage


# ------------------------------------------------------------ 2 · pre-alarm


def test_pre_alarm_conversion() -> None:
    assert [pre_alarm_c_to_f(c) for c in (0, 5, 7, 10, 20, 30, 140)] == [
        0, 9, 13, 18, 36, 54, 252,
    ]  # fmt: skip
    assert pre_alarm_c_to_f(200) == 255  # the byte's limit
    assert all(pre_alarm_f_to_c(pre_alarm_c_to_f(c)) == c for c in range(141))
    assert pre_alarm_f_to_c(14) == 8  # not a whole deg C: rounded
    assert pre_alarm_f_to_c(None) is None
    assert pre_alarm_f_to_c(256) is None
    # 253-255 deg F would be 141-142 deg C: shown as the limit, 140.
    assert [pre_alarm_f_to_c(f) for f in (252, 253, 254, 255)] == [140, 140, 140, 140]
    assert build_pre_alarm(252) == bytes.fromhex("062301fc000000")


@pytest.mark.parametrize(("celsius", "fahrenheit"), [(7, 13), (30, 54), (140, 252)])
async def test_number_sends_the_distance_in_whole_fahrenheit(
    hass: HomeAssistant, entry, no_ble, clock, celsius: int, fahrenheit: int
) -> None:
    coord = await _setup(hass, entry)
    _, device = _attach(coord)
    await _set_number(hass, PRE_ALARM, celsius)
    assert (
        device.written[-1] == bytes.fromhex("062301") + bytes([fahrenheit]) + b"\0\0\0"
    )
    assert device.pre_alarm == fahrenheit
    assert _state(hass, PRE_ALARM) == str(celsius)
    # With a target: sent again together with it.
    await _set_number(hass, "number.int_11i_b_target_temperature", 60)
    assert device.written[-1].endswith(
        bytes.fromhex("062301") + bytes([fahrenheit]) + b"\0\0\0"
    )
    assert coord.data.pre_alarm_f == fahrenheit


async def test_number_limits_and_rounded_device_value(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    coord = await _setup(hass, entry)
    _, device = _attach(coord)
    state = hass.states.get(PRE_ALARM)
    assert state.attributes["min"] == 0 and state.attributes["max"] == 140
    assert state.attributes["unit_of_measurement"] == "°C"
    # A distance: converted without an offset, never as an absolute temperature.
    assert state.attributes["device_class"] == "temperature_delta"
    written = len(device.written)
    with pytest.raises(ServiceValidationError):
        await _set_number(hass, PRE_ALARM, 141)
    assert len(device.written) == written
    # The device holds 14 deg F (the Inkbird app could not set it): shown as 8.
    device.pre_alarm = 14
    device.notify(bytes((6, 0x24, 0x0F, 14, 0x01, 0x00, 0x66)))
    await hass.async_block_till_done()
    assert _state(hass, PRE_ALARM) == "8"
    # 253-255 deg F would be 141-142 deg C, above the entity's maximum: 140.
    device.notify(bytes((6, 0x24, 0x0F, 255, 0x01, 0x00, 0x66)))
    await hass.async_block_till_done()
    assert _state(hass, PRE_ALARM) == "140"


async def test_number_unit_option_converts_the_distance_without_offset(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    """temperature_delta is not converted by the unit system (it stays deg C),
    but a unit chosen in the entity options converts as a distance: x1.8, no
    +32, both ways."""
    hass.config.units = US_CUSTOMARY_SYSTEM
    coord = await _setup(hass, entry)
    _, device = _attach(coord)
    device.pre_alarm = 18
    device.notify(bytes((6, 0x24, 0x0F, 18, 0x01, 0x00, 0x66)))
    await hass.async_block_till_done()
    state = hass.states.get(PRE_ALARM)
    assert state.state == "10" and state.attributes["unit_of_measurement"] == "°C"
    registry = er.async_get(hass)
    registry.async_update_entity_options(
        PRE_ALARM, "number", {"unit_of_measurement": "°F"}
    )
    await hass.async_block_till_done()
    state = hass.states.get(PRE_ALARM)
    assert float(state.state) == 18 and state.attributes["unit_of_measurement"] == "°F"
    assert state.attributes["max"] == 252
    await _set_number(hass, PRE_ALARM, 36)  # deg F
    assert device.pre_alarm == 36  # 20 deg C, not an absolute conversion


@pytest.mark.parametrize(
    ("value", "fahrenheit"),
    [
        ("off", 0),
        (0, 0),
        ("5", 9),
        (5, 9),
        ("10", 18),
        ("20", 36),
        ("30", 54),
        (7, 13),
        (30, 54),
        (140, 252),
    ],
)
async def test_services_take_numbers_and_the_old_strings(
    hass: HomeAssistant, entry, no_ble, clock, value: Any, fahrenheit: int
) -> None:
    coord = await _setup(hass, entry)
    _, device = _attach(coord)
    await _start(hass, entry, target=60, pre_alarm=value)
    assert coord.data.pre_alarm_f == fahrenheit
    assert device.pre_alarm == fahrenheit
    if fahrenheit:
        assert device.written[-1].endswith(
            bytes.fromhex("062301") + bytes([fahrenheit]) + b"\0\0\0"
        )
    await hass.services.async_call(
        DOMAIN,
        "update_cook",
        {"device_id": _device_id(hass, entry), "pre_alarm": 7},
        blocking=True,
    )
    assert device.pre_alarm == 13
    await hass.services.async_call(
        DOMAIN,
        "update_cook",
        {"device_id": _device_id(hass, entry), "pre_alarm": value},
        blocking=True,
    )
    assert device.pre_alarm == fahrenheit


@pytest.mark.parametrize(
    "value",
    [141, -1, 2.5, "x", "7.5", True, "inf", "-inf", "nan", "1e400", float("inf"), float("nan")],
)
async def test_services_refuse_other_pre_alarm_values(
    hass: HomeAssistant, entry, no_ble, clock, value: Any
) -> None:
    coord = await _setup(hass, entry)
    _, device = _attach(coord)
    written = len(device.written)
    for service in ("start_cook", "update_cook"):
        with pytest.raises(vol.Invalid):
            await hass.services.async_call(
                DOMAIN,
                service,
                {
                    "device_id": _device_id(hass, entry),
                    "target": 60,
                    "pre_alarm": value,
                },
                blocking=True,
            )
    assert len(device.written) == written


async def test_old_pre_alarm_select_leaves_the_registry(
    hass: HomeAssistant, entry, no_ble
) -> None:
    registry = er.async_get(hass)
    old = registry.async_get_or_create(
        "select",
        DOMAIN,
        f"{ADDR}_pre_alarm",
        config_entry=entry,
        suggested_object_id="int_11i_b_pre_alarm",
    )
    assert registry.async_get(old.entity_id) is not None
    await _setup(hass, entry)
    assert registry.async_get("select.int_11i_b_pre_alarm") is None
    assert hass.states.get("select.int_11i_b_pre_alarm") is None
    number = registry.async_get(PRE_ALARM)
    assert number is not None and number.unique_id == f"{ADDR}_pre_alarm"
    # A second setup (reload) has nothing left to remove.
    assert await hass.config_entries.async_reload(entry.entry_id)
    await hass.async_block_till_done()
    assert registry.async_get("select.int_11i_b_pre_alarm") is None


async def test_no_select_pre_alarm_on_a_fresh_install(
    hass: HomeAssistant, entry, no_ble
) -> None:
    await _setup(hass, entry)
    registry = er.async_get(hass)
    assert not [
        e
        for e in registry.entities.values()
        if e.domain == "select" and e.unique_id.endswith("_pre_alarm")
    ]


# ------------------------------------------------------------ 3 · recent


def _keys(coord) -> list[str]:
    return [item["food"] for item in coord.recent]


async def test_recent_order_duplicates_and_cap(
    hass: HomeAssistant, entry, no_ble, clock, hass_storage
) -> None:
    coord = await _setup(hass, entry)
    _attach(coord)
    assert coord.recent == []
    await _start(hass, entry, food_index=1, doneness=2)  # beef, medium rare
    await _start(hass, entry, food_index=2)  # chicken (no choice)
    await _start(hass, entry, food_index=5, doneness=3)  # pork, medium
    await _start(hass, entry, food_index=3, doneness=1)  # lamb, rare
    # The app's foods are kept as their successors in the list.
    assert _keys(coord) == ["lamb_rack", "pork_chop", "chicken_whole", "beef_steak"]
    first = coord.recent[0]
    # The app's rare lamb: the list's lamb rack starts at medium rare.
    assert first["doneness"] == "medium_rare"
    assert first["custom"] is None and first["oven_temperature"] is None
    assert dt_util.parse_datetime(first["at"]) is not None
    assert coord.recent[2] == {
        "food": "chicken_whole",
        "doneness": None,  # chicken has one doneness: no choice
        "custom": None,
        "oven_temperature": None,
        "at": coord.recent[2]["at"],
    }
    # The same settings again: to the front, no duplicate.
    await _start(hass, entry, food_index=1, doneness=2)
    assert _keys(coord) == ["beef_steak", "lamb_rack", "pork_chop", "chicken_whole"]
    # Another doneness of the same food is another start.
    await _start(hass, entry, food_index=1, doneness=4)
    assert [(i["food"], i["doneness"]) for i in coord.recent] == [
        ("beef_steak", "well_done"),  # the app's medium well
        ("beef_steak", "medium_rare"),
        ("lamb_rack", "medium_rare"),
        ("pork_chop", "medium"),
    ]
    assert len(coord.recent) == RECENT_MAX == 4
    await hass.async_block_till_done(wait_background_tasks=True)
    assert _stored(hass_storage, entry) == coord.recent


async def test_recent_custom_and_oven(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    coord = await _setup(hass, entry)
    _attach(coord)
    await _start(hass, entry, target=57, pre_alarm=7, oven_temperature=160)
    await _start(hass, entry, target=80, low=60)
    await _start(hass, entry, target=57, pre_alarm=7)  # no oven: other start
    assert [i["custom"] for i in coord.recent] == [
        {"mode": "target", "target": 57.2, "low": None, "pre_alarm": 7},
        {"mode": "range", "target": 80.0, "low": 60.0, "pre_alarm": 0},
        {"mode": "target", "target": 57.2, "low": None, "pre_alarm": 7},
    ]
    assert [i["oven_temperature"] for i in coord.recent] == [None, None, 160.0]
    assert all(i["food"] == "custom" and i["doneness"] is None for i in coord.recent)
    # Identical to the oldest one: moves to the front.
    await _start(hass, entry, target=57, pre_alarm=7, oven_temperature=160)
    assert [i["oven_temperature"] for i in coord.recent] == [160.0, None, None]
    # A failed start is not recorded.
    with pytest.raises(ServiceValidationError):
        await _start(hass, entry, target=60, low=50, pre_alarm=5)
    assert len(coord.recent) == 3


async def test_recent_survives_a_restart_and_drops_steak(
    hass: HomeAssistant, entry, no_ble, clock, hass_storage
) -> None:
    coord = await _setup(hass, entry)
    _attach(coord)
    await _start(hass, entry, food_index=1, doneness=2, oven_temperature=150)
    await _start(hass, entry, target=57, pre_alarm=7)
    await hass.async_block_till_done(wait_background_tasks=True)
    saved = list(coord.recent)
    assert _stored(hass_storage, entry) == saved
    assert await hass.config_entries.async_reload(entry.entry_id)
    await hass.async_block_till_done()
    assert entry.runtime_data is not coord
    assert entry.runtime_data.recent == saved

    # Old or damaged content: steak -> beef, duplicates fall away, junk is dropped.
    hass_storage[recent_storage_key(entry.entry_id)] = {
        "version": 1,
        "minor_version": 1,
        "key": recent_storage_key(entry.entry_id),
        "data": {
            "recent": [
                {"food": "steak", "doneness": "rare", "custom": None, "at": "a"},
                {"food": "beef", "doneness": "rare", "custom": None, "at": "b"},
                {"food": "nonsense"},
                "x",
                {"food": "custom", "custom": {"mode": "nope"}},
                {"food": "chicken", "doneness": None, "custom": None},
            ]
        },
    }
    assert await hass.config_entries.async_reload(entry.entry_id)
    await hass.async_block_till_done()
    assert [(i["food"], i["doneness"]) for i in entry.runtime_data.recent] == [
        ("beef_steak", "rare"),
        ("chicken_whole", None),
    ]


async def test_recent_store_removed_with_the_entry(
    hass: HomeAssistant, entry, no_ble, clock, hass_storage
) -> None:
    coord = await _setup(hass, entry)
    _attach(coord)
    await _start(hass, entry, food_index=1, doneness=2)
    await hass.async_block_till_done(wait_background_tasks=True)
    assert recent_storage_key(entry.entry_id) in hass_storage
    await hass.config_entries.async_remove(entry.entry_id)
    await hass.async_block_till_done()
    assert recent_storage_key(entry.entry_id) not in hass_storage


async def test_websocket_recent_query_and_subscription(
    hass: HomeAssistant, hass_ws_client, entry, no_ble, clock
) -> None:
    coord = await _setup(hass, entry)
    _attach(coord)
    ws = await hass_ws_client(hass)

    await ws.send_json(
        {"id": 1, "type": f"{DOMAIN}/recent", "entry_id": entry.entry_id}
    )
    msg = await ws.receive_json()
    assert msg["success"]
    assert msg["result"] == {"entry_id": entry.entry_id, "recent": []}

    await ws.send_json({"id": 2, "type": f"{DOMAIN}/recent", "entry_id": "nope"})
    msg = await ws.receive_json()
    assert not msg["success"] and msg["error"]["code"] == "not_found"

    await ws.send_json(
        {
            "id": 3,
            "type": f"{DOMAIN}/recent",
            "entry_id": entry.entry_id,
            "subscribe": True,
        }
    )
    msg = await ws.receive_json()
    assert msg["id"] == 3 and msg["type"] == "result" and msg["success"]
    assert msg["result"] is None
    msg = await ws.receive_json()  # initial state
    assert msg["id"] == 3 and msg["type"] == "event"
    assert msg["event"] == {"entry_id": entry.entry_id, "recent": []}

    await _start(hass, entry, food_index=1, doneness=2)
    msg = await ws.receive_json()  # no reload, no polling
    assert msg["id"] == 3 and msg["type"] == "event"
    assert [i["food"] for i in msg["event"]["recent"]] == ["beef_steak"]
    assert msg["event"]["recent"][0]["doneness"] == "medium_rare"

    await _start(hass, entry, target=57, pre_alarm=7)
    msg = await ws.receive_json()
    assert [i["food"] for i in msg["event"]["recent"]] == ["custom", "beef_steak"]
    assert msg["event"]["recent"][0]["custom"]["pre_alarm"] == 7

    await ws.send_json({"id": 4, "type": "unsubscribe_events", "subscription": 3})
    msg = await ws.receive_json()
    assert msg["id"] == 4 and msg["success"]
    await _start(hass, entry, target=58)  # nobody listens any more
    await ws.send_json(
        {"id": 5, "type": f"{DOMAIN}/recent", "entry_id": entry.entry_id}
    )
    msg = await ws.receive_json()
    assert msg["id"] == 5 and msg["type"] == "result", "no event after unsubscribe"
    assert [i["food"] for i in msg["result"]["recent"]] == ["custom", "custom", "beef_steak"]


async def test_websocket_recent_subscription_survives_entry_reload(
    hass: HomeAssistant, hass_ws_client, entry, no_ble, clock
) -> None:
    """The subscription belongs to the entry: after a reload the new
    coordinator's starts still arrive, and nothing keeps the old coordinator."""
    coord = await _setup(hass, entry)
    _attach(coord)
    ws = await hass_ws_client(hass)
    await ws.send_json(
        {
            "id": 3,
            "type": f"{DOMAIN}/recent",
            "entry_id": entry.entry_id,
            "subscribe": True,
        }
    )
    assert (await ws.receive_json())["success"]
    await ws.receive_json()  # initial state

    old = weakref.ref(coord)
    del coord
    assert await hass.config_entries.async_reload(entry.entry_id)
    await hass.async_block_till_done()
    new = entry.runtime_data
    assert new is not old()
    _attach(new)

    await _start(hass, entry, food_index=1, doneness=2)
    async with asyncio.timeout(5):  # a lost subscription must fail, not hang
        msg = await ws.receive_json()
    assert msg["id"] == 3 and msg["type"] == "event"
    assert [i["food"] for i in msg["event"]["recent"]] == ["beef_steak"]
    gc.collect()
    assert old() is None, "the old coordinator is not retained"
