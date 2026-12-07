"""Cooking session (0.3.0): presets, progress, ETA, entities, websocket, card."""

from __future__ import annotations

from datetime import timedelta
import json
import os
from pathlib import Path
import re
from typing import Any
from unittest.mock import patch

import pytest

pytest.importorskip("pytest_homeassistant_custom_component")

from pytest_homeassistant_custom_component.common import MockConfigEntry
from test_integration import MILLIS, _attach, _device_id, _setup, _state

from custom_components.inkbird_thermometer import coordinator as coord_mod, presets
from custom_components.inkbird_thermometer.const import (
    CARD_URL,
    CHAR_COMMAND,
    CHAR_TEMPERATURE,
    DOMAIN,
    session_storage_key,
)
from custom_components.inkbird_thermometer.frontend import _async_ensure_resource
from custom_components.inkbird_thermometer.protocol import (
    MODE_HIGH,
    MODE_LOW,
    MODE_RANGE,
)
from custom_components.inkbird_thermometer.session import (
    CookSession,
    eta_state,
    progress,
    rise_rate,
)
from homeassistant.const import STATE_UNAVAILABLE, STATE_UNKNOWN
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ServiceValidationError
from homeassistant.setup import async_setup_component
from homeassistant.util import dt as dt_util

PROGRESS = "sensor.int_11i_b_cook_progress"
ETA = "sensor.int_11i_b_cook_eta"
FINISH = "sensor.int_11i_b_estimated_finish"
START = "sensor.int_11i_b_cook_start"
FOOD = "sensor.int_11i_b_food"
DONENESS = "sensor.int_11i_b_doneness"
TEMP = "sensor.int_11i_b_temperature"
TARGET = "number.int_11i_b_target_temperature"
CLEAR = "button.int_11i_b_clear_target"

# Optional: path to a notes file with the preset table read from the app
# (not part of this repository); the comparison test is skipped without it.
RAW = Path(os.environ.get("INKBIRD_APP_PRESETS", "/nonexistent"))
T0 = dt_util.parse_datetime("2026-11-22T17:00:00+00:00")


@pytest.fixture
def clock():
    """The clock of the auth test vector (as in test_integration)."""
    with patch.object(coord_mod.time, "time_ns", return_value=MILLIS * 1_000_000):
        yield


def _session(**kw: Any) -> CookSession:
    values: dict[str, Any] = {
        "started": T0,
        "mode": MODE_HIGH,
        "target": 60.0,
        "low": None,
        "start_temperature": 20.0,
    }
    return CookSession(**(values | kw))


def _attach_authenticated(coord):
    """Connected and already authenticated (the freezer clock breaks auth)."""
    client, device = _attach(coord)
    coord.authenticated = device.authenticated = True
    return client, device


def _temp_frame(celsius: float) -> bytes:
    """ff01 payload: deg F x 100, little endian, plus the unknown byte."""
    return round((celsius * 9 / 5 + 32) * 100).to_bytes(2, "little") + b"\x00"


# ------------------------------------------------------------ preset table


def test_preset_table_integrity() -> None:
    """The table the card gets: the integration's list (ADR 0077)."""
    table = presets.as_dict()
    foods = table["foods"]
    assert len(foods) == 58  # 57 foods + custom
    assert len({f["key"] for f in foods}) == 58
    assert [c["key"] for c in table["categories"]][-1] == "custom"
    assert [d["name"] for d in table["doneness"]] == [
        "rare",
        "medium rare",
        "medium",
        "well done",
    ]
    assert [d["name_en"] for d in table["doneness"]] == [
        "rare",
        "medium rare",
        "medium",
        "well done",
    ]
    by_key = {f["key"]: f for f in foods}
    assert by_key["custom"]["name"] == "Eigene" and by_key["custom"]["levels"] == []
    assert "steak" not in by_key and "ribs" not in by_key
    assert [f["key"] for f in table["legacy_foods"]] == ["ribs", "shellfish"]
    assert table["custom"] == "custom"
    assert table["carryover"] == {"small": 3, "roast": 7, "bird": 6}
    for entry in by_key["beef_steak"]["levels"]:
        # The whole deg F the device gets; never more than half a deg F away.
        assert abs((entry["fahrenheit"] - 32) / 1.8 - entry["celsius"]) <= 0.28
    assert presets.f_to_c(195) == 91
    assert presets.f_to_c(130) == 54
    assert presets.f_to_c(150) == 66


@pytest.mark.skipif(not RAW.exists(), reason="app preset source not available")
def test_preset_table_matches_app_source() -> None:
    """Names, deg F and deg C equal the table read from the app."""
    text = RAW.read_text(encoding="utf-8")
    six_text = text.split("**6-Stufen-Tabelle")[1].split("\n\n")[0]
    six = re.findall(r"(\d+)(?: °F)? \((\d+)(?: °C)?\)", six_text)
    assert six  # 110 (43) ... 160 (71)
    rows = re.findall(
        r"^\| (\d+) \| [^|]+ \| ([^|]+) \| ([^|]+) \|$", text, re.MULTILINE
    )
    rows = [r for r in rows if r[0].isdigit()]
    assert len(rows) == 27
    for index, name, temps in rows:
        # The app's table (legacy, read-only): what a device can report.
        assert presets._LEGACY_FOODS[int(index)][1] == name.strip()
        expected = re.findall(r"(\d+) \((\d+)\)", temps)
        if "6-Stufen" in temps:
            expected = six
        got = [
            (str(fahrenheit), str(presets.f_to_c(fahrenheit)))
            for _, fahrenheit in sorted(presets.doneness_choices(int(index)).items())
        ]
        assert got == [(f, c) for f, c in expected], name


def test_preset_lookup() -> None:
    assert presets.lookup(1, 2).fahrenheit == 130  # steak medium rare
    assert presets.lookup(1, 2).f100 == 13000
    assert presets.lookup(2, None).fahrenheit == 165  # chicken default
    assert presets.lookup(2, 3) is None  # chicken has no medium
    assert presets.lookup(5, 0) is None  # pork has no blue rare
    assert presets.lookup(26, 0) is None  # custom
    assert presets.has_doneness_choice(8)
    assert not presets.has_doneness_choice(9)
    assert presets.food_index_from_byte(0x1B) == 26
    assert presets.food_index_from_byte(0x1C) is None
    assert presets.doneness_index_from_byte(0x0A) == 5
    assert presets.doneness_index_from_byte(0x02) is None


# ------------------------------------------------------------ math


def test_progress_math() -> None:
    s = _session()
    assert progress(None, 30) is None
    assert progress(s, None) is None
    assert progress(s, 20) == 0
    assert progress(s, 40) == 50
    assert progress(s, 59) == 97.5
    assert progress(s, 65) == 100  # clamped
    assert progress(s, 10) == 0  # clamped
    assert progress(s.with_(start_temperature=None), 30) is None
    # Started at/above the goal: 0 until reached, then 100.
    assert progress(s.with_(start_temperature=70), 55) == 0
    assert progress(s.with_(start_temperature=70), 60) == 100
    # Range: progress towards the lower bound.
    r = s.with_(mode=MODE_RANGE, low=50.0)
    assert progress(r, 35) == 50
    assert progress(r, 55) == 100
    # Lower limit only: no progress.
    assert progress(s.with_(mode=MODE_LOW, target=None, low=50.0), 30) is None


def _ramp(rate_per_min: float, seconds: int, step: int = 5, start: float = 30.0):
    t0 = T0.timestamp()
    return [
        (t0 + t, start + rate_per_min * t / 60) for t in range(0, seconds + 1, step)
    ]


def estimate_finish(session, readings):
    """Finish in state ``estimate`` (eta_state), else None."""
    state = eta_state(session, readings)
    return state[1] if state is not None and state[0] == "estimate" else None


def test_eta_rising() -> None:
    s = _session()
    readings = _ramp(1.0, 300)  # 30 -> 35 deg C in 5 min
    assert rise_rate(readings) * 60 == pytest.approx(1.0)
    # 25 deg C left at 1 deg C/min from the newest reading.
    assert estimate_finish(s, readings) == T0 + timedelta(minutes=30)
    # Only the last 5 minutes count: an earlier fast phase is ignored.
    early = [(t - 600, v - 20) for t, v in _ramp(3.0, 300)]  # 10 -> 25
    assert estimate_finish(s, early + readings) == T0 + timedelta(minutes=30)
    # Range: towards the lower bound.
    r = s.with_(mode=MODE_RANGE, low=45.0)
    assert estimate_finish(r, readings) == T0 + timedelta(minutes=15)


def test_eta_unknown_cases() -> None:
    s = _session()
    assert estimate_finish(s, _ramp(0.0, 300)) is None  # flat
    assert estimate_finish(s, _ramp(-1.0, 300)) is None  # falling
    # More than 24 h away (0.02 deg C/min, 30 deg C left): no estimate; a
    # slow but finite rise gives one (no minimum rate).
    assert estimate_finish(s, _ramp(0.02, 300)) is None
    assert estimate_finish(s, _ramp(0.04, 300)) is not None
    assert estimate_finish(s, _ramp(1.0, 55)) is None  # < 60 s of data
    assert estimate_finish(s, _ramp(1.0, 60, step=30)) is not None  # 3 points
    assert estimate_finish(s, _ramp(1.0, 120, step=120)) is None  # 2 points
    assert estimate_finish(s, []) is None
    assert estimate_finish(None, _ramp(1.0, 300)) is None
    assert estimate_finish(s, _ramp(1.0, 300, start=61)) is None  # reached
    low_only = s.with_(mode=MODE_LOW, target=None, low=50.0)
    assert estimate_finish(low_only, _ramp(1.0, 300)) is None


def test_eta_noisy_rise() -> None:
    """Sensor noise of +-0.1 deg C does not throw the estimate off."""
    s = _session(target=50.0)
    noise = [0.1, -0.1, 0.05, -0.05, 0.0]
    readings = [
        (t, v + noise[i % len(noise)]) for i, (t, v) in enumerate(_ramp(0.5, 300))
    ]
    eta = estimate_finish(s, readings)
    # 50 - 32.5 = 17.5 deg C at 0.5 deg C/min = 35 min after the newest reading.
    expected = T0 + timedelta(minutes=5 + 35)
    assert abs((eta - expected).total_seconds()) <= 120


def test_session_dict_roundtrip() -> None:
    s = _session(food_index=1, doneness_index=2, pre_alarm=5)
    assert CookSession.from_dict(s.as_dict()) == s
    assert CookSession.from_dict({"started": "x", "mode": 16}) is None
    assert CookSession.from_dict({}) is None


# ------------------------------------------------------------ Home Assistant


async def test_preset_start_sends_exact_fahrenheit_and_starts_session(
    hass: HomeAssistant, entry, no_ble, clock, freezer, hass_storage
) -> None:
    freezer.move_to(T0)
    coord = await _setup(hass, entry)
    _, device = _attach_authenticated(coord)
    coord.handle_notification(CHAR_TEMPERATURE, _temp_frame(20.0))
    target = {"device_id": _device_id(hass, entry)}
    for entity_id in (FOOD, DONENESS, START, PROGRESS, FINISH):
        assert _state(hass, entity_id) == STATE_UNKNOWN

    # The card's payload: beef (1), medium rare (2) = 130 deg F / 54 deg C.
    await hass.services.async_call(
        DOMAIN,
        "start_cook",
        {
            **target,
            "food_index": 1,
            "doneness": 2,
            "target": 54,
            "mode": "target",
            "pre_alarm": "off",
        },
        blocking=True,
    )
    # 13000 = 0x32c8, doneness 03, food byte 02 (beef).
    assert device.written[-1] == bytes.fromhex("09010110c832e02e03020423010000")
    await hass.async_block_till_done()
    # The app's beef is the list's beef steak (the doneness stays readable).
    assert _state(hass, FOOD) == "beef_steak"
    assert _state(hass, DONENESS) == "medium_rare"
    assert dt_util.parse_datetime(_state(hass, START)) == T0
    assert _state(hass, PROGRESS) == "0.0"
    assert coord.session.target == 54.4  # 130 deg F
    stored = hass_storage[session_storage_key(entry.entry_id)]["data"]["session"]
    assert stored["food_index"] == 1 and stored["start_temperature"] == 20.0

    # Brisket 195 deg F shows as 91 deg C; 91 deg C would go back as 196.
    await hass.services.async_call(
        DOMAIN,
        "start_cook",
        {**target, "food_index": 9, "doneness": 5, "target": 91},
        blocking=True,
    )
    assert device.written[-1][3:6] == bytes.fromhex("102c4c")  # 19500
    assert _state(hass, FOOD) == "brisket"
    assert _state(hass, DONENESS) == STATE_UNKNOWN  # no doneness choice

    # Without a target the preset fills it in (food default: well done).
    await hass.services.async_call(
        DOMAIN, "start_cook", {**target, "food_index": 2}, blocking=True
    )
    assert device.written[-1] == bytes.fromhex("090101107440e02e0a030423010000")

    with pytest.raises(ServiceValidationError):
        await hass.services.async_call(
            DOMAIN,
            "start_cook",
            {**target, "food_index": 5, "doneness": 0},
            blocking=True,
        )


async def test_progress_and_eta_follow_readings(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    freezer.move_to(T0)
    coord = await _setup(hass, entry)
    _attach_authenticated(coord)
    coord.handle_notification(CHAR_TEMPERATURE, _temp_frame(30.0))
    await hass.services.async_call(
        DOMAIN,
        "start_cook",
        {"device_id": _device_id(hass, entry), "target": 60},
        blocking=True,
    )
    await hass.async_block_till_done()
    assert _state(hass, FOOD) == "custom"
    assert _state(hass, DONENESS) == STATE_UNKNOWN
    assert _state(hass, ETA) == "estimating"
    # 1 deg C per minute for 2 minutes, a reading every 10 s.
    for step in range(1, 13):
        freezer.tick(10)
        coord.handle_notification(CHAR_TEMPERATURE, _temp_frame(30 + step / 6))
    await hass.async_block_till_done()
    # The target ack says 60.0 deg C (140 deg F); start 30, now 32.
    assert float(_state(hass, PROGRESS)) == pytest.approx(6.7, abs=0.05)
    # Only 2 deg C above the start: no number yet.
    assert _state(hass, ETA) == "estimating"
    assert _state(hass, FINISH) == STATE_UNKNOWN
    # 8 more minutes: 10 deg C above the start. The rise minute (6:00-7:00,
    # mean 36.4) ends at 7:00; the rate counts readings from there and needs
    # ETA_MIN_SPAN (1 minute) of them.
    for step in range(13, 61):
        freezer.tick(10)
        coord.handle_notification(CHAR_TEMPERATURE, _temp_frame(30 + step / 6))
    await hass.async_block_till_done()
    state = hass.states.get(ETA)
    assert state.state == "estimate"
    assert state.attributes["method"] == "line"
    # 20 deg C left at 1 deg C/min from 17:10 -> 17:30.
    eta = dt_util.parse_datetime(_state(hass, FINISH))
    assert abs((eta - (T0 + timedelta(minutes=30))).total_seconds()) <= 60
    # Ten completed minutes in the curve, means of each minute.
    assert [o for o, _ in coord.curve] == [i * 60 for i in range(10)]
    assert coord.curve[1][1] == 31.4  # 31.0 ... 31.83


async def test_number_target_starts_session_and_keeps_start(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    freezer.move_to(T0)
    coord = await _setup(hass, entry)
    _attach_authenticated(coord)
    await hass.services.async_call(
        "number", "set_value", {"entity_id": TARGET, "value": 55}, blocking=True
    )
    await hass.async_block_till_done()
    assert dt_util.parse_datetime(_state(hass, START)) == T0
    # No temperature yet: the first reading becomes the start temperature.
    assert coord.session.start_temperature is None
    coord.handle_notification(CHAR_TEMPERATURE, _temp_frame(25.0))
    assert coord.session.start_temperature == 25.0

    freezer.tick(600)
    await hass.services.async_call(
        "number", "set_value", {"entity_id": TARGET, "value": 60}, blocking=True
    )
    await hass.async_block_till_done()
    assert coord.session.target == 60.0
    assert dt_util.parse_datetime(_state(hass, START)) == T0  # same session

    # start_cook while a session runs starts a new one.
    await hass.services.async_call(
        DOMAIN,
        "start_cook",
        {"device_id": _device_id(hass, entry), "target": 60},
        blocking=True,
    )
    assert coord.session.started == T0 + timedelta(seconds=600)

    await hass.services.async_call(
        "button", "press", {"entity_id": CLEAR}, blocking=True
    )
    await hass.async_block_till_done()
    assert coord.session is None
    for entity_id in (FOOD, START, PROGRESS):
        assert _state(hass, entity_id) == STATE_UNKNOWN


async def test_session_survives_disconnect_ends_without_target(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    coord = await _setup(hass, entry)
    client, _ = _attach(coord)
    await hass.services.async_call(
        DOMAIN,
        "start_cook",
        {"device_id": _device_id(hass, entry), "food_index": 1, "doneness": 3},
        blocking=True,
    )
    coord._async_handle_disconnect(client)
    await hass.async_block_till_done()
    assert coord.session is not None
    assert _state(hass, FOOD) == "beef_steak"  # session sensors stay available
    assert _state(hass, DONENESS) == "medium"
    assert _state(hass, PROGRESS) == STATE_UNAVAILABLE
    assert _state(hass, FINISH) == STATE_UNAVAILABLE

    # Reconnected; the device still has the target: same session.
    client, _ = _attach(coord)
    started = coord.session.started
    coord.handle_notification(
        CHAR_COMMAND, bytes.fromhex("09020110b036e02e0509")
    )  # 140 deg F, doneness 05, food 09
    assert coord.session.started == started

    # The device reports no target (e.g. cleared on the station).
    coord.handle_notification(CHAR_COMMAND, bytes.fromhex("09020100000000000000"))
    await hass.async_block_till_done()
    assert coord.session is None
    assert _state(hass, FOOD) == STATE_UNKNOWN


async def test_session_restored_after_restart(
    hass: HomeAssistant, entry: MockConfigEntry, no_ble, hass_storage
) -> None:
    stored = _session(food_index=1, doneness_index=4, target=65.6, pre_alarm=5)
    hass_storage[session_storage_key(entry.entry_id)] = {
        "version": 1,
        "minor_version": 1,
        "key": session_storage_key(entry.entry_id),
        "data": {"session": stored.as_dict()},
    }
    coord = await _setup(hass, entry)
    assert coord.session == stored
    assert _state(hass, FOOD) == "beef_steak"
    assert _state(hass, DONENESS) == "medium_well"
    assert dt_util.parse_datetime(_state(hass, START)) == T0
    assert _state(hass, PROGRESS) == STATE_UNAVAILABLE  # not connected yet


async def test_websocket_commands(
    hass: HomeAssistant, hass_ws_client, entry, no_ble, clock
) -> None:
    coord = await _setup(hass, entry)
    _attach(coord)
    ws = await hass_ws_client(hass)

    await ws.send_json({"id": 1, "type": f"{DOMAIN}/presets"})
    msg = await ws.receive_json()
    assert msg["success"]
    by_key = {f["key"]: f for f in msg["result"]["foods"]}
    assert by_key["beef_steak"]["name"].startswith("Rindersteak")
    assert by_key["beef_steak"]["short"] == "Rindersteak"
    assert by_key["beef_steak"]["levels"][2] == {
        "key": "medium",
        "celsius": 55,
        "fahrenheit": 131,
    }
    assert msg["result"]["custom"] == "custom"

    await ws.send_json(
        {"id": 2, "type": f"{DOMAIN}/session", "device_id": _device_id(hass, entry)}
    )
    msg = await ws.receive_json()
    assert msg["result"] == {
        "entry_id": entry.entry_id,
        "session": None,
        "custom": None,
    }

    await hass.services.async_call(
        DOMAIN,
        "start_cook",
        {"entity_id": TEMP, "target": 60, "low": 50},
        blocking=True,
    )
    await ws.send_json({"id": 3, "type": f"{DOMAIN}/session", "entity_id": TEMP})
    msg = await ws.receive_json()
    session = msg["result"]["session"]
    assert session["mode"] == MODE_RANGE
    assert session["target"] == 60.0 and session["low"] == 50.0
    assert session["pre_alarm"] == 0  # no pre-alarm in range mode
    assert session["food_index"] == 26
    # The custom settings of that start (deg C), for the card's form.
    assert msg["result"]["custom"] == {
        "mode": "range",
        "target": 60.0,
        "low": 50.0,
        "pre_alarm": 0,
        "oven_temperature": None,
    }

    await ws.send_json({"id": 4, "type": f"{DOMAIN}/session", "device_id": "nope"})
    msg = await ws.receive_json()
    assert not msg["success"]
    assert msg["error"]["code"] == "not_found"


async def test_lovelace_resource_registered(
    hass: HomeAssistant, entry, no_ble, caplog
) -> None:
    assert await async_setup_component(hass, "lovelace", {})
    await _setup(hass, entry)
    await hass.async_block_till_done()
    version = json.loads(
        (
            Path(__file__).parents[1]
            / "custom_components/inkbird_thermometer/manifest.json"
        ).read_text()
    )["version"]
    resources = hass.data["lovelace"].resources
    ours = [r for r in resources.async_items() if r["url"].startswith(CARD_URL)]
    assert [r["url"] for r in ours] == [f"{CARD_URL}?v={version}"]
    assert ours[0]["type"] == "module"
    await _async_ensure_resource(hass, f"{CARD_URL}?v={version}")
    assert (
        len([r for r in resources.async_items() if r["url"].startswith(CARD_URL)]) == 1
    )
    await _async_ensure_resource(hass, f"{CARD_URL}?v=9.9.9")
    ours = [r for r in resources.async_items() if r["url"].startswith(CARD_URL)]
    assert [r["url"] for r in ours] == [f"{CARD_URL}?v=9.9.9"]
    assert any(
        getattr(r, "canonical", None) == CARD_URL
        for r in hass.http.app.router.resources()
    )


async def test_no_lovelace_does_not_crash(hass: HomeAssistant, caplog) -> None:
    await _async_ensure_resource(hass, f"{CARD_URL}?v=0.4.0")
    assert "Lovelace not loaded" in caplog.text


async def test_old_resource_removed_and_ours_on_last_removal(
    hass: HomeAssistant, entry, no_ble
) -> None:
    """10: the pre-rename card resource goes; ours goes with the last entry."""
    assert await async_setup_component(hass, "lovelace", {})
    resources = hass.data["lovelace"].resources
    await resources.async_load()
    resources.loaded = True
    await resources.async_create_item(
        {"res_type": "module", "url": "/inkbird_int11ib/inkbird-cook-card.js?v=0.3.1"}
    )
    await resources.async_create_item({"res_type": "module", "url": "/other/card.js"})
    await _setup(hass, entry)
    await hass.async_block_till_done()
    urls = [r["url"] for r in resources.async_items()]
    assert not any(u.startswith("/inkbird_int11ib/") for u in urls)
    assert "/other/card.js" in urls
    assert any(u.startswith(CARD_URL) for u in urls)
    # A second entry stays: the resource stays on removing the first.
    other = MockConfigEntry(
        domain=DOMAIN,
        unique_id="AA:BB:CC:DD:EE:00",
        data={"address": "AA:BB:CC:DD:EE:00"},
    )
    other.add_to_hass(hass)
    assert await hass.config_entries.async_remove(entry.entry_id)
    await hass.async_block_till_done()
    assert any(r["url"].startswith(CARD_URL) for r in resources.async_items())
    assert await hass.config_entries.async_remove(other.entry_id)
    await hass.async_block_till_done()
    urls = [r["url"] for r in resources.async_items()]
    assert urls == ["/other/card.js"]


async def test_websocket_device_lookup_without_deprecation(
    hass: HomeAssistant, hass_ws_client, entry, no_ble, clock, caplog
) -> None:
    """device_id lookup works and does not touch DeviceEntry.config_entries.

    HA 2026.11+ warns (and 2027.10 drops) DeviceEntry.config_entries; older
    versions only have it. The lookup must work on both.
    """
    coord = await _setup(hass, entry)
    _attach(coord)
    ws = await hass_ws_client(hass)
    await ws.send_json(
        {"id": 1, "type": f"{DOMAIN}/session", "device_id": _device_id(hass, entry)}
    )
    msg = await ws.receive_json()
    assert msg["success"]
    assert msg["result"]["entry_id"] == entry.entry_id
    assert "DeviceEntry.config_entries" not in caplog.text
