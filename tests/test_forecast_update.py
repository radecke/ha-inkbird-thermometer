"""0.5.0: forecast curve, pre-alarm with the session, update_cook.

The forecast is checked on forecast_points (both models) and on the
CookTracker the coordinator runs; pre-alarm and update_cook through the
fake device (0x01 + 0x23 -> 0x02 + 0x24, as the real one answers).
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from datetime import timedelta
import itertools
import math
import random
from typing import Any
from unittest.mock import patch

import pytest

pytest.importorskip("pytest_homeassistant_custom_component")

from pytest_homeassistant_custom_component.common import (
    MockConfigEntry,
    async_fire_time_changed,
)
from test_eta import CUSTOM, ETA, STEAK, _feed, _start
from test_eta_hold import _newton, _simulate
from test_integration import MILLIS, _device_id, _setup, _state
from test_session import T0, _session

from custom_components.inkbird_thermometer import coordinator as coord_mod
from custom_components.inkbird_thermometer.const import (
    DOMAIN,
    RESPONSE_TIMEOUT,
    history_storage_key,
    session_storage_key,
)
from custom_components.inkbird_thermometer.coordinator import RESTART_GOAL_GAP
from custom_components.inkbird_thermometer.protocol import (
    DONENESS_BYTES,
    MODE_HIGH,
    MODE_LOW,
    MODE_RANGE,
    TargetAck,
    celsius_to_f100,
    split_frames,
)
from custom_components.inkbird_thermometer.sensor import InkbirdSessionSensor
from custom_components.inkbird_thermometer.session import (
    CURVE_INTERVAL,
    ETA_ESTIMATE,
    ETA_MIN_SPAN,
    FORECAST_SEGMENTS,
    METHOD_LINE,
    METHOD_NEWTON,
    SETTLE_MAX_MINUTES,
    CookTracker,
    _first_from,
    forecast_points,
    newton_remaining,
    peak_rate,
    rise_index,
    rise_rate,
    settled_index,
    steady_rise,
)
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError
from homeassistant.util import dt as dt_util


@pytest.fixture
def clock():
    """The clock of the auth test vector (as in test_eta)."""
    with patch.object(coord_mod.time, "time_ns", return_value=MILLIS * 1_000_000):
        yield


# ------------------------------------------------------------ forecast


def test_forecast_line_is_straight_to_the_finish() -> None:
    points = forecast_points(METHOD_LINE, (1000.0, 40.0), 1000.0 + 1200, 60.0)
    assert points is not None
    assert len(points) == FORECAST_SEGMENTS + 1
    assert points[0] == [1000, 40.0]
    assert points[-1] == [2200, 60.0]
    steps = [b[1] - a[1] for a, b in itertools.pairwise(points)]
    assert max(steps) - min(steps) < 0.11  # equal steps (0.1 rounding)
    assert all(b[0] > a[0] for a, b in itertools.pairwise(points))


def test_forecast_newton_is_the_model_curve() -> None:
    """Newton: the exponential approach to the oven temperature that
    newton_remaining computed the finish from (same tau)."""
    oven, v0, end, rate = 110.0, 40.0, 80.0, 0.02
    remaining = newton_remaining(v0, end, oven, rate)
    assert remaining is not None
    points = forecast_points(METHOD_NEWTON, (0.0, v0), remaining, end, oven)
    assert points is not None
    tau = (oven - v0) / rate
    for t, value in points[:-1]:
        assert value == pytest.approx(oven - (oven - v0) * math.exp(-t / tau), abs=0.11)
    assert points[-1] == [round(remaining), end]
    # Slowing down towards the goal (concave), unlike the straight line.
    steps = [b[1] - a[1] for a, b in itertools.pairwise(points)]
    assert all(b < a for a, b in itertools.pairwise(steps))
    line = forecast_points(METHOD_LINE, (0.0, v0), remaining, end)
    assert line is not None
    assert points[6][1] > line[6][1]


def test_forecast_unusable_input() -> None:
    assert forecast_points(METHOD_LINE, (100.0, 40.0), 100.0, 60.0) is None
    assert forecast_points(METHOD_LINE, (0.0, 60.0), 600.0, 60.0) is None
    assert forecast_points(METHOD_NEWTON, (0.0, 40.0), 600.0, 60.0) is None
    assert forecast_points(METHOD_NEWTON, (0.0, 40.0), 600.0, 60.0, 55.0) is None


def test_tracker_forecast_follows_the_estimate() -> None:
    """Only with an estimate; ends at its finish and goal; starts at the
    newest curve point."""
    tracker = CookTracker()
    session = _session(target=60.0, start_temperature=20.0)
    run = _simulate(session, lambda t: 20 + t / 60, 0.25, tracker=tracker)
    now = T0.timestamp() + run.states[-1][0]
    eta = tracker.eta(run.session, now)
    assert eta is not None and eta[0] == ETA_ESTIMATE and eta[2] == METHOD_LINE
    forecast = tracker.forecast(run.session, now)
    assert forecast is not None
    assert forecast[-1] == [round(eta[1].timestamp()), 60.0]
    offset, celsius = tracker.curve[-1]
    assert forecast[0] == [round(T0.timestamp() + offset + CURVE_INTERVAL / 2), celsius]
    # Before the rise: no estimate, no forecast.
    early = CookTracker()
    _simulate(session, lambda t: 20 + t / 600, 0.1, tracker=early)
    assert early.forecast(session, T0.timestamp() + 360) is None
    assert tracker.forecast(None, now) is None


def test_tracker_forecast_changes_only_with_curve_or_finish() -> None:
    """Every attribute change is a state write: the forecast changes only
    with a new curve point (once a minute) or a new finish, not with every
    reading."""
    tracker = CookTracker()
    session = _session(target=80.0, start_temperature=20.0)
    seen: list[tuple[int, Any, Any]] = []
    t = 0.0
    while t <= 40 * 60:
        now = T0 + timedelta(seconds=t)
        result = tracker.add_reading(session, now, 20 + t / 60)
        if result.changes:
            session = session.with_(**result.changes)
        eta = tracker.eta(session, now.timestamp())
        forecast = tracker.forecast(session, now.timestamp())
        seen.append((len(tracker.curve), eta and eta[1], forecast))
        t += 5
    assert sum(f is not None for *_, f in seen) > 100
    for (points, finish, forecast), (points2, finish2, forecast2) in itertools.pairwise(
        seen
    ):
        if forecast != forecast2:
            assert points != points2 or finish != finish2


def test_tracker_forecast_newton() -> None:
    core = _newton(110.0, 5.0, 60)
    tracker = CookTracker()
    session = _session(target=57.0, oven_temperature=110.0, start_temperature=None)
    run = _simulate(session, core, 0.55, tracker=tracker)
    now = T0.timestamp() + run.states[-1][0]
    eta = tracker.eta(run.session, now)
    assert eta is not None
    assert eta[0] == ETA_ESTIMATE and eta[2] == METHOD_NEWTON
    forecast = tracker.forecast(run.session, now)
    assert forecast is not None
    steps = [b[1] - a[1] for a, b in itertools.pairwise(forecast)]
    assert steps[0] > steps[-2] > 0  # slowing down towards the goal
    assert forecast[-1][1] == 57.0


# ------------------------------------------------------------ in Home Assistant


async def test_cook_eta_forecast_attribute(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    coord = await _start(hass, entry, freezer, target=95, food_index=CUSTOM)
    assert "forecast" in InkbirdSessionSensor._unrecorded_attributes
    _feed(hass, coord, freezer, lambda t: 40 + t / 120, 3 * 60)
    await hass.async_block_till_done()
    assert _state(hass, ETA) == "estimating"
    assert "forecast" not in hass.states.get(ETA).attributes
    assert hass.states.get(ETA).attributes["risen"] is False
    _feed(hass, coord, freezer, lambda t: 41.5 + t / 60, 15 * 60)
    await hass.async_block_till_done()
    attributes = hass.states.get(ETA).attributes
    assert _state(hass, ETA) == "estimate"
    assert attributes["risen"] is True
    forecast = attributes["forecast"]
    assert len(forecast) == FORECAST_SEGMENTS + 1
    assert forecast[-1][1] == 95.0
    assert forecast[-1][0] == round(coord.session_finish.timestamp())


# ------------------------------------------------------------ pre-alarm


async def test_pre_alarm_from_the_device_answer(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    """The session's pre-alarm is the device's 0x24 answer (deg C option),
    stored with the session; a 0x02 before the 0x24 keeps it."""
    coord = await _start(
        hass, entry, freezer, target=60, food_index=CUSTOM, pre_alarm="10"
    )
    assert coord.session.pre_alarm == 10
    assert coord._store_data()["session"]["pre_alarm"] == 10
    # The device reports another value: it wins over what was sent.
    coord._client.device.notify(bytes((6, 0x24, 0x0F, 36, 0x01, 0x00, 0x66)))
    assert coord.session.pre_alarm == 20
    # After a reconnect the 0x02 may come before the 0x24: kept.
    coord.data = coord_mod.replace(coord.data, pre_alarm_f=None)
    ack = coord.last_target_ack
    assert ack is not None
    coord._session_from_ack(ack)
    assert coord.session.pre_alarm == 20


async def test_pre_alarm_survives_a_restart(
    hass: HomeAssistant, entry: MockConfigEntry, no_ble, hass_storage, freezer
) -> None:
    freezer.move_to(T0 + timedelta(minutes=30))
    session = _session(target=80.0, pre_alarm=5)
    hass_storage[session_storage_key(entry.entry_id)] = {
        "version": 1,
        "minor_version": 1,
        "key": session_storage_key(entry.entry_id),
        "data": {"session": session.as_dict(), "curve": []},
    }
    coord = await _setup(hass, entry)
    assert coord.session is not None
    assert coord.session.pre_alarm == 5
    # The device's target after the reconnect, before its 0x24 answer.
    coord._session_from_ack(
        TargetAck(1, MODE_HIGH, celsius_to_f100(80.0), 12000, 0, 0x1B)
    )
    assert coord.session.pre_alarm == 5
    assert coord.session.started == T0


# ------------------------------------------------------------ update_cook


async def _update(hass: HomeAssistant, entry: MockConfigEntry, **data: Any) -> None:
    await hass.services.async_call(
        DOMAIN,
        "update_cook",
        {"device_id": _device_id(hass, entry), **data},
        blocking=True,
    )
    await hass.async_block_till_done()


async def test_update_cook_keeps_the_session(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    """New target and pre-alarm: same start, curve, stall flags and no
    history entry; the ETA follows the new goal."""
    coord = await _start(hass, entry, freezer, target=80, food_index=CUSTOM)
    _feed(hass, coord, freezer, lambda t: 40 + t / 60, 15 * 60)
    await hass.async_block_till_done()
    old = coord.session
    curve = list(coord.curve)
    coord.tracker.stall_seen = True
    finish_before = coord.session_finish
    assert finish_before is not None
    device = coord._client.device
    await _update(hass, entry, target=90, pre_alarm="5")
    frames = split_frames(device.written[-1])
    assert [f.cmd for f in frames] == [0x01, 0x23]
    assert frames[1].payload[1] == 9  # 5 deg C pre-alarm = 9 deg F
    assert frames[0].payload[7] == 0x1B  # food kept (custom)
    session = coord.session
    assert session.started == old.started
    assert session.start_temperature == old.start_temperature
    assert session.target == 90.0
    assert session.pre_alarm == 5
    assert coord.curve == curve
    assert coord.tracker.stall_seen
    assert coord.cook_history == []
    _feed(hass, coord, freezer, lambda t: 55 + t / 60, 60)
    assert coord.session_finish is not None
    assert coord.session_finish > finish_before
    # Range: the target stays, the pre-alarm goes off (target mode only);
    # lower limit only: no pre-alarm either.
    await _update(hass, entry, mode="range", low=70)
    assert (coord.session.mode, coord.session.target) == (MODE_RANGE, 90.0)
    assert coord.session.low == 70.0
    assert coord.session.pre_alarm == 0
    assert device.pre_alarm == 0
    await _update(hass, entry, mode="low")
    assert coord.session.mode == MODE_LOW
    assert coord.session.pre_alarm == 0
    assert device.pre_alarm == 0
    assert coord.session.started == old.started
    assert coord.session_eta is None


async def test_update_cook_needs_a_session(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    await _setup(hass, entry)
    with pytest.raises(ServiceValidationError):
        await _update(hass, entry, target=60)


# ------------------------------------------------------------ review round 1


async def test_update_cook_queued_behind_finish_or_start(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    """T1: values are resolved under the command lock: an update queued
    behind finish_cook does not re-arm the device (no new cook), one
    queued behind start_cook does not touch the new cook."""
    coord = await _start(hass, entry, freezer, target=80, food_index=CUSTOM)
    device = coord._client.device
    target = {"device_id": _device_id(hass, entry)}
    await coord._command_lock.acquire()
    finish = hass.async_create_task(
        hass.services.async_call(DOMAIN, "finish_cook", target, blocking=True)
    )
    update = hass.async_create_task(
        hass.services.async_call(
            DOMAIN, "update_cook", {**target, "target": 85}, blocking=True
        )
    )
    await asyncio.sleep(0)
    await asyncio.sleep(0)
    coord._command_lock.release()
    await finish
    with pytest.raises(ServiceValidationError):
        await update
    await hass.async_block_till_done()
    assert coord.session is None
    assert split_frames(device.written[-1])[0].payload[1] == 0  # the clear
    # Behind a new start: the new cook keeps its values.
    await hass.services.async_call(
        DOMAIN, "start_cook", {**target, "target": 80}, blocking=True
    )
    assert coord.session is not None
    freezer.tick(60)
    await coord._command_lock.acquire()
    start = hass.async_create_task(
        hass.services.async_call(
            DOMAIN,
            "start_cook",
            {**target, "food_index": STEAK, "doneness": 2},
            blocking=True,
        )
    )
    update = hass.async_create_task(
        hass.services.async_call(
            DOMAIN, "update_cook", {**target, "pre_alarm": "5"}, blocking=True
        )
    )
    await asyncio.sleep(0)
    await asyncio.sleep(0)
    coord._command_lock.release()
    await start
    with pytest.raises(ServiceValidationError):
        await update
    await hass.async_block_till_done()
    assert coord.session.food_index == STEAK
    assert coord.session.target == 54.4
    assert coord.session.pre_alarm == 0


async def test_update_cook_infers_range_and_refuses_unused_values(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    """T2: a lower limit in target mode (or a target in lower-limit-only
    mode) makes a range, like start_cook; with an explicit mode that does
    not use it, an error - never silently dropped."""
    coord = await _start(hass, entry, freezer, target=80, food_index=CUSTOM)
    await _update(hass, entry, low=60)
    assert (coord.session.mode, coord.session.target, coord.session.low) == (
        MODE_RANGE,
        80.0,
        60.0,
    )
    await _update(hass, entry, mode="low", low=55)
    assert coord.session.mode == MODE_LOW
    await _update(hass, entry, target=75)
    assert (coord.session.mode, coord.session.target, coord.session.low) == (
        MODE_RANGE,
        75.0,
        55.0,
    )
    for data in ({"mode": "target", "low": 50}, {"mode": "low", "target": 70}):
        with pytest.raises(ServiceValidationError):
            await _update(hass, entry, **data)
    assert coord.session.mode == MODE_RANGE


async def test_update_cook_falls_back_to_the_session(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    """T3: pre-alarm not answered since a reconnect: the session's value is
    sent, not 0 (which would clear it on the device)."""
    coord = await _start(
        hass, entry, freezer, target=80, food_index=CUSTOM, pre_alarm="10"
    )
    device = coord._client.device
    coord.data = coord_mod.replace(coord.data, pre_alarm_f=None)
    await _update(hass, entry, target=85)
    assert split_frames(device.written[-1])[1].payload[1] == 18
    assert coord.session.pre_alarm == 10


async def test_update_values_after_a_restart(
    hass: HomeAssistant, entry: MockConfigEntry, no_ble, hass_storage, freezer
) -> None:
    """T3: after a restart (no ack, no 0x24 yet) target, low, pre-alarm,
    food and doneness come from the session; deg F round trip exact."""
    freezer.move_to(T0 + timedelta(minutes=30))
    session = _session(target=62.8, pre_alarm=5, food_index=1, doneness_index=2)
    hass_storage[session_storage_key(entry.entry_id)] = {
        "version": 1,
        "minor_version": 1,
        "key": session_storage_key(entry.entry_id),
        "data": {"session": session.as_dict(), "curve": []},
    }
    coord = await _setup(hass, entry)
    cook = coord._update_values(T0, None, None, None, None)
    assert cook.mode == MODE_HIGH
    assert cook.high_f100 == 14500  # 62.8 deg C = 145 deg F, as acked
    assert cook.pre_alarm_f == 9
    assert (cook.food, cook.doneness) == (2, DONENESS_BYTES[2])  # beef
    assert coord._update_values(T0, None, None, None, 36).pre_alarm_f == 36
    with pytest.raises(ServiceValidationError):
        coord._update_values(T0 + timedelta(seconds=1), None, None, None, None)


async def test_update_cook_keeps_the_device_value_in_fahrenheit(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    """A pre-alarm change alone re-sends the acked deg F target unchanged."""
    coord = await _start(
        hass, entry, freezer, target=63.3, food_index=CUSTOM
    )  # 146 deg F
    device = coord._client.device
    await _update(hass, entry, pre_alarm="5")
    frame = split_frames(device.written[-1])[0]
    assert int.from_bytes(frame.payload[2:4], "little") == 14600
    assert coord.session.target == 63.3


async def test_update_cook_on_a_done_cook(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    """A goal raised well above the temperature makes a done cook run
    again; it stays the same cook (own write, no app restart)."""
    coord = await _start(hass, entry, freezer, target=50, food_index=CUSTOM)
    _feed(hass, coord, freezer, lambda t: 40 + t / 60, 12 * 60)
    _feed(hass, coord, freezer, lambda t: 51 - t / 120, 4 * 60)
    old = coord.session
    assert old.reached_at is not None
    await _update(hass, entry, target=50 + RESTART_GOAL_GAP + 10)
    assert coord.session.started == old.started
    assert coord.session.reached_at is None
    assert coord.cook_history == []
    assert _state(hass, ETA) != "done"


async def test_update_cook_late_ack(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    """A lost answer, then the late ack: still the same cook, new values."""
    coord = await _start(hass, entry, freezer, target=80, food_index=CUSTOM)
    old = coord.session
    device = coord._client.device
    device.answer = False
    call = hass.async_create_task(_update(hass, entry, target=90))
    await asyncio.sleep(0)
    await asyncio.sleep(0)
    freezer.tick(RESPONSE_TIMEOUT + 1)
    async_fire_time_changed(hass)
    with pytest.raises(HomeAssistantError):
        await call
    cook = device.written[-1]
    device.notify(b"\x09\x02" + cook[2 : cook[0] + 1])
    await hass.async_block_till_done()
    assert coord.session.started == old.started
    assert coord.session.target == 90.0
    assert coord.cook_history == []
    assert coord._failed_write is None


# ------------------------------------------------------------ pre-alarm: target only


@pytest.mark.parametrize(
    "data",
    [
        {"mode": "range", "target": 60, "low": 50, "pre_alarm": "5"},
        {"target": 60, "low": 50, "pre_alarm": "10"},  # range inferred
        {"mode": "low", "low": 50, "pre_alarm": "10"},
        {"low": 50, "pre_alarm": "5"},  # lower limit only inferred
    ],
)
async def test_start_cook_refuses_pre_alarm_with_range(
    hass: HomeAssistant, entry, no_ble, clock, data
) -> None:
    """As in the Inkbird app (lower limit and pre-alarm exclude each other)."""
    coord = await _setup(hass, entry)
    with pytest.raises(ServiceValidationError) as err:
        await hass.services.async_call(
            DOMAIN,
            "start_cook",
            {"device_id": _device_id(hass, entry), **data},
            blocking=True,
        )
    assert err.value.translation_key == "pre_alarm_not_in_range"
    assert coord.session is None


async def test_update_cook_pre_alarm_only_in_target_mode(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    """A pre-alarm with range is refused (explicit or inferred range); a
    running pre-alarm goes off when the cook turns into a range without
    naming one; back in target mode it can be set again."""
    coord = await _start(
        hass, entry, freezer, target=80, food_index=CUSTOM, pre_alarm="10"
    )
    device = coord._client.device
    for data in (
        {"mode": "range", "low": 60, "pre_alarm": "5"},
        {"low": 60, "pre_alarm": "10"},
    ):
        with pytest.raises(ServiceValidationError) as err:
            await _update(hass, entry, **data)
        assert err.value.translation_key == "pre_alarm_not_in_range"
    assert (coord.session.mode, coord.session.pre_alarm) == (MODE_HIGH, 10)
    await _update(hass, entry, low=60)  # inferred range, pre-alarm not named
    assert split_frames(device.written[-1])[1].payload[1] == 0
    assert (coord.session.mode, coord.session.pre_alarm) == (MODE_RANGE, 0)
    # Running range: a pre-alarm alone is refused, "off" is fine.
    with pytest.raises(ServiceValidationError):
        await _update(hass, entry, pre_alarm="5")
    await _update(hass, entry, pre_alarm="off", low=55)
    assert coord.session.low == 55.0
    await _update(hass, entry, mode="target", pre_alarm="20")
    assert (coord.session.mode, coord.session.pre_alarm) == (MODE_HIGH, 20)


async def test_pre_alarm_number_follows_the_mode(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    """The number refuses a pre-alarm with a range or a lower limit alone
    ("off" is fine); in target mode it sets it."""
    coord = await _start(hass, entry, freezer, target=80, low=60, food_index=CUSTOM)
    assert coord.data.target_mode == MODE_RANGE
    written = len(coord._client.device.written)
    for mode in ("range", "low"):
        if mode == "low":
            await _update(hass, entry, mode="low")
            written = len(coord._client.device.written)
        with pytest.raises(ServiceValidationError) as err:
            await _select_pre_alarm(hass, "5")
        assert err.value.translation_key == "pre_alarm_not_in_range"
        assert len(coord._client.device.written) == written
        await _select_pre_alarm(hass, "off")
    await _update(hass, entry, mode="target", target=80)
    await _select_pre_alarm(hass, "10")
    assert coord.session.pre_alarm == 10
    assert _state(hass, "number.int_11i_b_pre_alarm") == "10"


async def _select_pre_alarm(hass: HomeAssistant, option: str) -> None:
    await hass.services.async_call(
        "number",
        "set_value",
        {
            "entity_id": "number.int_11i_b_pre_alarm",
            "value": 0 if option == "off" else int(option),
        },
        blocking=True,
    )
    await hass.async_block_till_done()


async def test_update_cook_refuses_pre_alarm_with_lower_limit_only(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    """Same rule as range: refused, not silently sent off."""
    coord = await _start(
        hass, entry, freezer, target=80, food_index=CUSTOM, pre_alarm="10"
    )
    written = len(coord._client.device.written)
    with pytest.raises(ServiceValidationError) as err:
        await _update(hass, entry, mode="low", low=50, pre_alarm="10")
    assert err.value.translation_key == "pre_alarm_not_in_range"
    assert len(coord._client.device.written) == written
    assert (coord.session.mode, coord.session.pre_alarm) == (MODE_HIGH, 10)
    await _update(hass, entry, mode="low", low=50)  # not named: off
    assert (coord.session.mode, coord.session.pre_alarm) == (MODE_LOW, 0)


@pytest.mark.parametrize(
    ("entity", "service", "data", "mode"),
    [
        ("select.int_11i_b_alarm_mode", "select_option", {"option": "range"}, 0x11),
        ("select.int_11i_b_alarm_mode", "select_option", {"option": "low"}, 0x01),
        ("number.int_11i_b_lower_limit", "set_value", {"value": 60}, 0x11),
    ],
)
async def test_entity_paths_send_no_pre_alarm_outside_target_mode(
    hass: HomeAssistant, entry, no_ble, clock, freezer, entity, service, data, mode
) -> None:
    """Alarm mode select and lower-limit number re-send the running values:
    the pre-alarm goes off with the range / lower limit (one place,
    _cook_frame), as in the Inkbird app."""
    coord = await _start(
        hass, entry, freezer, target=80, food_index=CUSTOM, pre_alarm="10"
    )
    device = coord._client.device
    coord._last_low_f100 = celsius_to_f100(60)
    await hass.services.async_call(
        entity.split(".")[0], service, {"entity_id": entity, **data}, blocking=True
    )
    await hass.async_block_till_done()
    frames = split_frames(device.written[-1])
    assert frames[0].payload[1] == mode
    assert frames[1].payload[1] == 0
    assert coord.session.pre_alarm == 0
    # The target number while a range runs: still no pre-alarm.
    if mode == 0x11:
        await hass.services.async_call(
            "number",
            "set_value",
            {"entity_id": "number.int_11i_b_target_temperature", "value": 85},
            blocking=True,
        )
        frames = split_frames(device.written[-1])
        assert (frames[0].payload[1], frames[1].payload[1]) == (0x11, 0)


# ------------------------------------------------------------ 0.5.0b2: rate after the rise

FIELD_START = dt_util.parse_datetime("2026-11-22T16:43:47+00:00")


def _field_cook(
    after: Callable[[float], float], minutes: float
) -> tuple[CookTracker, Any, list[tuple[float, Any]]]:
    """The owner's cook of 2026-11-22: start 22.22 deg C, target 50, the
    probe at about 35 deg C within the first minute; ``after(t)`` from 60 s
    on. A reading every 5 s."""
    tracker = CookTracker()
    session = _session(started=FIELD_START, target=50.0, start_temperature=22.22)
    states = []
    t = 0.0
    while t <= minutes * 60:
        now = FIELD_START + timedelta(seconds=t)
        value = 22.22 + (35.2 - 22.22) * t / 50 if t < 50 else after(t)
        result = tracker.add_reading(session, now, value)
        if result.changes:
            session = session.with_(**result.changes)
        states.append((t, tracker.eta(session, now.timestamp())))
        t += 5
    return tracker, session, states


def test_step_then_flat_gives_no_estimate() -> None:
    """Live bug: the 22 -> 35 deg C step of the first minute made a flat
    probe 3.1 deg C/min (finish 5 minutes away). The rate starts after the
    step has settled: flat, no estimate."""
    tracker, session, states = _field_cook(lambda t: 35.3, 15)
    assert tracker.rise_reached and tracker.rate_from is not None
    offset = tracker.rate_from - FIELD_START.timestamp()
    assert offset >= CURVE_INTERVAL and offset % CURVE_INTERVAL == 0
    assert all(eta[0] == "estimating" for _, eta in states)
    assert tracker.forecast(session, FIELD_START.timestamp() + states[-1][0]) is None
    # The field's slight drift (35.21 -> 35.48 deg C in 5 minutes): its own
    # slow rate, hours away - not the step's 5 minutes.
    tracker, session, states = _field_cook(lambda t: 35.21 + 0.27 * (t - 50) / 300, 15)
    finishes = [eta[1] for _, eta in states if eta[0] == "estimate"]
    assert finishes
    assert min(finishes) - FIELD_START > timedelta(hours=2)


def _settling(tau: float, rise: float) -> Callable[[float], float]:
    """Probe put into the food at 22.22 deg C, settling exponentially
    (time constant ``tau`` s) towards 35.3 deg C while the food rises
    ``rise`` deg C/min."""
    return lambda t: 35.3 - (35.3 - 22.22) * math.exp(-t / tau) + rise / 60 * t


def _true_finish(f: Callable[[float], float], goal: float = 50.0) -> float:
    lo, hi = 0.0, 48 * 3600.0
    for _ in range(80):
        mid = (lo + hi) / 2
        lo, hi = (lo, mid) if f(mid) >= goal else (mid, hi)
    return hi


@pytest.mark.parametrize("tau", [40, 60])
@pytest.mark.parametrize(
    ("noise", "rise"), [(0.0, 0.0), (0.0, 0.2), (0.0, 1.0), (0.02, 0.2), (0.02, 1.0)]
)
def test_settling_tail_stays_out_of_the_rate(
    tau: float, noise: float, rise: float
) -> None:
    """Review: exponential settling (tau 40 / 60 s) after the step. Flat:
    no estimate (noise-free; with noise a flat probe's random slope can
    give a far estimate, as before). Rising 0.2 / 1 deg C/min: every
    estimate of the first 10 minutes (while more than 5 minutes are left)
    within 15 % of the true remaining time; with reading noise 0.02 deg C
    within 25 % (the first estimates rest on 1 minute of readings,
    ETA_MIN_SPAN, so noise alone moves them about 10 %)."""
    f = _settling(tau, rise)
    rnd = random.Random(3)
    tracker = CookTracker()
    session = _session(target=50.0, start_temperature=22.22)
    finish = _true_finish(f) if rise else None
    first: float | None = None
    t = 0.0
    while t <= 40 * 60:
        now = T0 + timedelta(seconds=t)
        result = tracker.add_reading(session, now, f(t) + rnd.gauss(0, noise))
        if result.changes:
            session = session.with_(**result.changes)
        eta = tracker.eta(session, now.timestamp())
        if eta is not None and eta[0] == "estimate":
            assert finish is not None, f"estimate for a flat probe at {t} s"
            first = t if first is None else first
            left = finish - t
            if t < first + 600 and left > 300:
                got = eta[1].timestamp() - now.timestamp()
                bound = 0.25 if noise else 0.15
                assert abs(got / left - 1) <= bound, (t, got / 60, left / 60)
        t += 5
    assert tracker.rate_from is not None
    if rise:
        assert first is not None
        # Not before the settling, which ends after the tail is gone.
        assert first >= tracker.rate_from - T0.timestamp() + ETA_MIN_SPAN


def test_steady_rise_settles_at_the_rise() -> None:
    """No step: the fast path settles at the rise reading (0.5.0b4; before:
    the end of the rise minute). The threshold: max(start 20, lowest
    minute mean 20.5) + 6 = 26.5 deg C, two readings in a row."""
    tracker = CookTracker()
    session = _session(target=80.0, start_temperature=20.0)
    t = 0.0
    while t <= 15 * 60:
        tracker.add_reading(session, T0 + timedelta(seconds=t), 20 + t / 60)
        t += 5
    assert tracker.rise_at == T0.timestamp() + 390
    assert tracker.rate_from == tracker.rise_at


def test_rate_after_restart_uses_post_settling_readings_only() -> None:
    """The settling end is stored; after a restart the estimate is made
    from new readings after it only (the step is long gone, and a restart
    during the settling keeps excluding the tail)."""
    f = _settling(60, 0.2)
    tracker = CookTracker()
    session = _session(target=50.0, start_temperature=22.22)
    t = 0.0
    while t <= 6 * 60:  # restart before the settling ends
        result = tracker.add_reading(session, T0 + timedelta(seconds=t), f(t))
        if result.changes:
            session = session.with_(**result.changes)
        t += 5
    assert tracker.rate_from is None
    tracker.flush_minute()
    stored = tracker.as_store()
    assert stored["rate_from"] is None
    restored = CookTracker()
    restored.restore(session, stored)
    finish = _true_finish(f)
    while t <= 30 * 60:
        now = T0 + timedelta(seconds=t)
        restored.add_reading(session, now, f(t))
        eta = restored.eta(session, now.timestamp())
        if eta is not None and eta[0] == "estimate":
            assert restored.rate_from is not None
            assert all(
                r >= restored.rate_from
                for r, _ in restored.readings
                if r >= restored.rate_from - 1
            )
            got = eta[1].timestamp() - now.timestamp()
            assert abs(got / (finish - t) - 1) <= 0.15
        t += 5
    assert restored.rate_from is not None
    # Stored as found: a second restart keeps it.
    again = CookTracker()
    again.restore(session, restored.as_store())
    assert again.rate_from == restored.rate_from


def test_peak_rate_starts_after_the_settling() -> None:
    """The step's minutes never make the peak rate (stall / Newton)."""
    f = _settling(60, 0.2)
    tracker = CookTracker()
    session = _session(target=80.0, start_temperature=22.22)
    t = 0.0
    while t <= 25 * 60:
        tracker.add_reading(session, T0 + timedelta(seconds=t), f(t))
        t += 5
    assert tracker.peak is not None
    assert tracker.peak.rate * 60 == pytest.approx(0.2, abs=0.02)
    # From the rise (the old start) the step's tail inflates it.
    old = peak_rate(tracker.curve, 22.22)
    assert old is not None and old.rate > tracker.peak.rate


# ------------------------------------------------------------ 0.5.0b3: settling criterion

LIVE_WATER_MEANS = [20.97, 23.24, 25.56, 27.42, 29.70, 31.29, 33.31]


def _minutes(means: list[float]) -> list[tuple[int, float]]:
    return [(i * 60, v) for i, v in enumerate(means)]


def test_settled_index_live_water_test() -> None:
    """Live water test 2026-11-22 (start 20.79 deg C, minute means above):
    the increases scatter 1.59-2.32 deg C, settled in the rise minute."""
    curve = _minutes(LIVE_WATER_MEANS)
    assert rise_index(curve, 20.79) == 3
    assert settled_index(curve, 20.79) == 3


@pytest.mark.parametrize("tau", [40, 60])
def test_settled_index_step_tail_stays_unsettled(tau: float) -> None:
    """A step's tail (increase shrinking by e^(-60/tau) a minute) never
    counts as settled; only the backstop ends it."""
    means = [22.22] + [
        35.3 - 13.08 * math.exp(-(k * 60 + 30) / tau) for k in range(1, 15)
    ]
    curve = _minutes(means)
    first = rise_index(curve, 22.22)
    assert first is not None
    assert settled_index(curve[: first + SETTLE_MAX_MINUTES], 22.22) is None
    assert settled_index(curve, 22.22) == first + SETTLE_MAX_MINUTES


def test_settled_index_noisy_steady_rise() -> None:
    """Increases scattering +-30 % around 2 deg C/min: settled within 2
    minutes of the rise in 98 % of 200 random rises, all within 5 (the
    level check, SETTLE_LEVEL, costs a few; 0.5.0b4 review)."""
    late = []
    for seed in range(200):
        rnd = random.Random(seed)
        means, value = [], 20.0
        for _ in range(15):
            means.append(value)
            value += 2.0 * (1 + rnd.uniform(-0.3, 0.3))
        curve = _minutes(means)
        first = rise_index(curve, 20.0)
        settled = settled_index(curve, 20.0)
        assert first is not None and settled is not None
        late.append(settled - first)
    assert sum(d <= 2 for d in late) >= 0.97 * len(late)
    assert max(late) <= 5


def test_settled_index_non_positive_increase() -> None:
    """A non-positive earlier increase counts as stopped (no rising tail):
    -0.1 then +0.6 passes minute 5, +0.5 after +0.6 minute 6 - two in a
    row (SETTLE_CHECKS)."""
    curve = _minutes([20.0, 21.0, 27.0, 28.0, 27.9, 28.5, 29.0])
    assert rise_index(curve, 20.0) == 2
    assert settled_index(curve, 20.0) == 6
    # Minute 5 alone is not enough: the minute before it shrank (-0.1 < 0.6).
    assert settled_index(curve[:6], 20.0) is None


def test_live_water_test_first_estimate() -> None:
    """Regression 0.5.0b3: the live water test stayed estimating (the
    old criterion wanted increases within 10 %). Readings through the live
    minute means (then on at about 2 deg C/min): the first estimate at
    most about 2 minutes after the rise minute, at about 2 deg C/min."""
    started = dt_util.parse_datetime("2026-11-22T17:17:34+00:00")
    mids = [(i * 60 + 30, v) for i, v in enumerate(LIVE_WATER_MEANS)]
    slope = (mids[-1][1] - mids[-3][1]) / (mids[-1][0] - mids[-3][0])

    def value(t: float) -> float:
        if t <= mids[0][0]:
            return 20.79 + (mids[0][1] - 20.79) * t / mids[0][0]
        for (ta, va), (tb, vb) in itertools.pairwise(mids):
            if t <= tb:
                return va + (vb - va) * (t - ta) / (tb - ta)
        return mids[-1][1] + slope * (t - mids[-1][0])

    tracker = CookTracker()
    session = _session(started=started, target=60.0, start_temperature=20.79)
    first: float | None = None
    t = 0.0
    while t <= 15 * 60 and first is None:
        now = started + timedelta(seconds=t)
        result = tracker.add_reading(session, now, value(t))
        if result.changes:
            session = session.with_(**result.changes)
        eta = tracker.eta(session, now.timestamp())
        if eta is not None and eta[0] == "estimate":
            first = t
        t += 5
    rise_end = 4 * 60  # rise minute 18:20:34-18:21:34
    assert first is not None
    assert first <= rise_end + 120, first
    rate = rise_rate(tracker.readings, tracker.rate_from)
    assert rate is not None
    assert rate * 60 == pytest.approx(2.0, abs=0.3)


# ------------------------------------------------------------ 0.5.0b3 review: jumps after a flat start


def _flat_then_jump(
    insert: float, tau: float = 50.0, rate: float = 0.5, warm: float = 0.0
) -> Callable[[float], float]:
    """Probe at 22 deg C (warming ``warm`` deg C/min) until ``insert`` s,
    then put into hot food: 13.3 deg C settling with ``tau`` s on top of a
    true rise of ``rate`` deg C/min (the reviewer's simulation)."""

    def f(t: float) -> float:
        base = 22.0 + warm / 60 * min(t, insert)
        if t < insert:
            return base
        dt = t - insert
        return base + 13.3 * (1 - math.exp(-dt / tau)) + rate / 60 * dt

    return f


def _run(
    f: Callable[[float], float], seconds: float, start: float = 22.0
) -> tuple[CookTracker, Any, float | None, float | None, float | None]:
    """Tracker over ``f`` (a reading every 5 s): tracker, session, time of
    the first estimate, its rate (deg C/min) and its remaining minutes."""
    tracker = CookTracker()
    session = _session(target=60.0, start_temperature=start)
    t = 0.0
    while t <= seconds:
        now = T0 + timedelta(seconds=t)
        result = tracker.add_reading(session, now, f(t))
        if result.changes:
            session = session.with_(**result.changes)
        eta = tracker.eta(session, now.timestamp())
        if eta is not None and eta[0] == "estimate":
            rate = rise_rate(tracker.readings, tracker.rate_from)
            assert rate is not None
            left = (eta[1].timestamp() - now.timestamp()) / 60
            return tracker, session, t, rate * 60, left
        t += 5
    return tracker, session, None, None, None


@pytest.mark.parametrize("insert", [150, 170, 200, 230])
@pytest.mark.parametrize("warm", [0.0, 0.3])
def test_jump_after_flat_start_stays_unsettled(insert: float, warm: float) -> None:
    """Review blocker: flat (or slowly warming) minutes, then a jump in
    minute 2, 3 or 4. A flat minute before the rise is no "stopped"
    increase and the jump is a step (SETTLE_STEP): the tail stays out, the
    first rate is within 15 % of the true 0.5 deg C/min and the estimate
    within 15 % of the true remaining time."""
    f = _flat_then_jump(insert, warm=warm)
    tracker, _, first, rate, left = _run(f, 30 * 60)
    assert first is not None and rate is not None and left is not None
    assert rate == pytest.approx(0.5, rel=0.15)
    true_left = (_true_finish(f, 60.0) - first) / 60
    assert left == pytest.approx(true_left, rel=0.15), (left, true_left)
    # Unsettled during the tail: the settling minute's own increase is at
    # most 20 % above the true rise.
    rise = rise_index(tracker.curve, 22.0)
    settled = _first_from(tracker.curve, T0.timestamp(), tracker.rate_from)
    assert rise is not None and settled is not None
    assert settled - 1 > rise
    k = settled - 1
    increase = tracker.curve[k][1] - tracker.curve[k - 1][1]
    assert increase <= 0.5 * 1.2 + 0.1  # (curve rounded to 0.1 deg C)
    # The peak rate (stall, Newton) starts there too.
    assert tracker.peak is None or tracker.peak.rate * 60 < 0.7


@pytest.mark.parametrize("rate", [0.1, 0.15, 0.2, 0.25, 0.3])
def test_settling_rounded_curve_as_exact(rate: float) -> None:
    """Review: the stored curve is rounded to 0.1 deg C (a 0.15 deg C/min
    rise reads 0.1 / 0.2 / 0.1): it settles where the exact one does."""
    values = [20.0 + (0 if i < 1 else 6.2) + rate * i for i in range(30)]
    exact = _minutes(values)
    rounded = _minutes([round(v, 1) for v in values])
    assert settled_index(rounded, 20.0) == settled_index(exact, 20.0)


@pytest.mark.parametrize("rate", [0.1, 0.2, 0.3])
@pytest.mark.parametrize("means", [True, False])
def test_settling_after_restart_as_live(rate: float, means: bool) -> None:
    """Restart during the settling (at the end of a minute, so the flushed
    minute is complete): with the stored unrounded means it settles exactly
    where an uninterrupted run does; an older store (rounded curve only)
    within two minutes of it."""
    f = _flat_then_jump(150, rate=rate)
    live, *_ = _run(f, 25 * 60)
    tracker = CookTracker()
    session = _session(target=60.0, start_temperature=22.0)
    t = 0.0
    while t < 6 * 60:
        result = tracker.add_reading(session, T0 + timedelta(seconds=t), f(t))
        if result.changes:
            session = session.with_(**result.changes)
        t += 5
    assert tracker.rate_from is None
    tracker.flush_minute()
    stored = tracker.as_store()
    assert stored["means"]
    if not means:
        del stored["means"]
    restored = CookTracker()
    restored.restore(session, stored)
    while t <= 25 * 60 and restored.rate_from is None:
        restored.add_reading(session, T0 + timedelta(seconds=t), f(t))
        t += 5
    assert restored.rate_from is not None and live.rate_from is not None
    if means:
        assert restored.rate_from == live.rate_from
    else:
        assert abs(restored.rate_from - live.rate_from) <= 120


def test_settled_index_noisy_steady_rise_40_percent() -> None:
    """+-40 % on the increases (rougher than real data): usually settled
    within 2 minutes, at the latest at the backstop."""
    late = []
    for seed in range(2000):
        rnd = random.Random(seed)
        means, value = [], 20.0
        for _ in range(20):
            means.append(value)
            value += 2.0 * (1 + rnd.uniform(-0.4, 0.4))
        curve = _minutes(means)
        first = rise_index(curve, 20.0)
        settled = settled_index(curve, 20.0)
        assert first is not None and settled is not None
        late.append(settled - first)
    # 0.5.0b4 review: the level check (SETTLE_LEVEL) costs time here -
    # 89 % within 2 minutes (was 98 %); i.i.d. +-40 % is rougher than the
    # live data (+-20 %).
    assert sum(d <= 2 for d in late) >= 0.85 * len(late)
    assert max(late) <= SETTLE_MAX_MINUTES


def test_settled_index_gap_and_fall() -> None:
    """Increases per minute over the time between points (a reconnect
    gap), the backstop on time; a probe falling after the rise counts as
    settled (harmless: a negative rate gives no estimate)."""
    gap = [(0, 22.0), (60, 30.0), (120, 33.5), (180, 34.8)]
    gap += [(540, 36.0), (600, 36.3), (660, 36.6), (720, 36.9)]
    assert rise_index(gap, 22.0) == 1
    # 34.8 -> 36.0 over 6 minutes is 0.2/min (not 1.2): steady from 600 on.
    assert settled_index(gap, 22.0) == 6
    # Backstop on time: 10 minutes after the rise even with few points.
    sparse = [(0, 22.0), (60, 30.0), (120, 33.5), (180, 34.8), (720, 35.0)]
    assert settled_index(sparse, 22.0) == 4
    assert settled_index(_minutes([20, 23, 27, 30, 29, 28, 27.5, 27]), 20) == 3


# ------------------------------------------------------------ 0.5.0b4: fast path


def _through_means(
    start: float, means: list[float], then: float
) -> Callable[[float], float]:
    """Readings through the minute means (at their mid times), from
    ``start`` at 0 s, then on at ``then`` deg C/min."""
    mids = [(i * 60 + 30, v) for i, v in enumerate(means)]

    def f(t: float) -> float:
        if t <= mids[0][0]:
            return start + (mids[0][1] - start) * t / mids[0][0]
        for (ta, va), (tb, vb) in itertools.pairwise(mids):
            if t <= tb:
                return va + (vb - va) * (t - ta) / (tb - ta)
        return mids[-1][1] + then / 60 * (t - mids[-1][0])

    return f


def _first_estimate(
    f: Callable[[float], float], start: float, target: float, started: Any = T0
) -> tuple[float | None, float | None, CookTracker]:
    tracker = CookTracker()
    session = _session(started=started, target=target, start_temperature=start)
    t = 0.0
    while t <= 30 * 60:
        now = started + timedelta(seconds=t)
        result = tracker.add_reading(session, now, f(t))
        if result.changes:
            session = session.with_(**result.changes)
        eta = tracker.eta(session, now.timestamp())
        if eta is not None and eta[0] == "estimate":
            rate = rise_rate(tracker.readings, tracker.rate_from)
            return t, None if rate is None else rate * 60, tracker
        t += 5
    return None, None, tracker


def test_steady_rise_live_fast_path() -> None:
    """Live 2026-11-22: start 18:42:15 at 22.12 deg C, a steady rise
    (+3.1 / +2.8 / +2.5 / +2.6 deg C a minute, no step); the estimate came
    at 18:47:21 and the cook was done at 18:53:44. With the rise on
    readings and the fast path: no later than 18:45:45, at about 2.6."""
    started = dt_util.parse_datetime("2026-11-22T17:42:15+00:00")
    means = [23.59, 26.71, 29.53, 32.03, 34.62, 37.19, 41.14]
    first, rate, tracker = _first_estimate(
        _through_means(22.12, means, 2.6), 22.12, 60.0, started
    )
    assert first is not None and rate is not None
    assert first <= 3 * 60 + 30, first  # 18:45:45
    assert rate == pytest.approx(2.6, rel=0.15)
    # The rise is the reading (two in a row) 6 deg C above the start.
    assert tracker.rise_at is not None
    assert tracker.rate_from == tracker.rise_at
    # Threshold max(start, lowest minute mean 23.59) + 6 = 29.59 deg C.
    assert tracker.rise_at - started.timestamp() <= 155


def test_steak_lag_then_rise() -> None:
    """Fridge start at 5 deg C, about a minute of lag, then 5 deg C/min to
    54 deg C (about 11 minutes): the estimate within the first half."""

    def steak(t: float) -> float:
        # Smooth lag: the rate grows from 0 to 5 deg C/min around 1 minute
        # (logistic, integrated).
        return 5 + _integral(t)

    def _integral(t: float) -> float:
        # Integral of the logistic rate above (closed form).
        k = 15.0
        return (
            5
            / 60
            * k
            * (math.log1p(math.exp((t - 60) / k)) - math.log1p(math.exp(-60 / k)))
        )

    finish = next(t for t in range(0, 3600, 5) if steak(t) >= 54)
    first, rate, tracker = _first_estimate(steak, 5.0, 54.0)
    assert first is not None and rate is not None
    assert first <= finish / 2, (first, finish)
    assert rate == pytest.approx(5.0, rel=0.15)
    assert tracker.rate_from == tracker.rise_at


@pytest.mark.parametrize("tau", [40, 60])
@pytest.mark.parametrize("rise", [0.0, 0.2, 1.0])
def test_fast_path_never_takes_a_step(tau: float, rise: float) -> None:
    """A step from the start (tau 40 / 60 s): the fast path never accepts
    it (two shrinking increases after the largest)."""
    tracker = CookTracker()
    session = _session(target=50.0, start_temperature=22.22)
    f = _settling(tau, rise)
    t = 0.0
    while t <= 20 * 60:
        result = tracker.add_reading(session, T0 + timedelta(seconds=t), f(t))
        if result.changes:
            session = session.with_(**result.changes)
        t += 5
    assert tracker.rise_at is not None
    assert tracker.rate_from is None or tracker.rate_from > tracker.rise_at + 120


def test_steady_rise_points() -> None:
    """steady_rise on its own: lag then steady passes, a step does not,
    too few increases are not enough."""
    lag = [(0, 5.0), (30, 5.0), (90, 7.5), (150, 12.5), (210, 17.5), (270, 22.4)]
    assert steady_rise(lag)
    step = [(0, 22.0), (30, 28.5), (90, 33.0), (150, 34.5), (210, 35.1)]
    assert not steady_rise(step)
    assert not steady_rise(lag[:4])


@pytest.mark.parametrize("tau", [40, 60, 80])
def test_first_rate_after_a_step_grid(tau: float) -> None:
    """Review B1: steps (8 / 13.3 / 20 deg C) at 0-290 s, then a ramp of
    0.2 / 0.5 / 1 deg C/min, reading noise 0.03 deg C: the first
    estimate's rate is never more than 1.5 times the true one (the fast
    path compares with the largest increase; the settling needs a level)."""
    started = dt_util.parse_datetime("2026-11-22T17:00:00+00:00")
    worst = 0.0
    for amp in (8.0, 13.3, 20.0):
        for ramp in (0.2, 0.5, 1.0):
            for insert in range(0, 300, 40):
                rnd = random.Random(insert)

                def f(t: float, amp=amp, ramp=ramp, insert=insert) -> float:
                    if t < insert:
                        return 22.0
                    dt = t - insert
                    return 22 + amp * (1 - math.exp(-dt / tau)) + ramp / 60 * dt

                tracker = CookTracker()
                session = _session(started=started, target=60.0, start_temperature=22.0)
                t = 0.0
                while t <= 1800:
                    now = started + timedelta(seconds=t)
                    tracker.add_reading(session, now, f(t) + rnd.gauss(0, 0.03))
                    eta = tracker.eta(session, now.timestamp())
                    if eta is not None and eta[0] == "estimate":
                        rate = rise_rate(tracker.readings, tracker.rate_from)
                        assert rate is not None
                        worst = max(worst, rate * 60 / ramp)
                        assert rate * 60 <= 1.5 * ramp, (amp, ramp, insert, rate * 60)
                        break
                    t += 10
    assert worst > 1.0


# ------------------------------------------------------------ 0.5.0b5: custom settings


async def test_custom_settings_stored_updated_and_restored(
    hass: HomeAssistant, entry, no_ble, clock, freezer, hass_storage
) -> None:
    """start_cook with the custom food stores its settings (deg C) in the
    history store; update_cook follows; a preset food leaves them; a
    restart keeps them."""
    coord = await _start(
        hass,
        entry,
        freezer,
        target=62,
        food_index=CUSTOM,
        pre_alarm="5",
        oven_temperature=120,
    )
    assert coord.custom_settings == {
        "mode": "target",
        "target": 62.2,  # as the device took it: 144 deg F
        "low": None,
        "pre_alarm": 5,
        "oven_temperature": 120.0,
    }
    await _update(hass, entry, mode="range", low=55)
    assert coord.custom_settings == {
        "mode": "range",
        "target": 62.2,  # the device's answer: 144 deg F
        "low": 55.0,
        "pre_alarm": 0,
        "oven_temperature": 120.0,
    }
    await hass.services.async_call(
        DOMAIN,
        "start_cook",
        {"device_id": _device_id(hass, entry), "food_index": STEAK, "doneness": 2},
        blocking=True,
    )
    await hass.async_block_till_done()
    assert coord.custom_settings["mode"] == "range"
    key = history_storage_key(entry.entry_id)
    assert hass_storage[key]["data"]["custom"] == coord.custom_settings
    # Restart: loaded from the store.
    saved = coord.custom_settings
    assert await hass.config_entries.async_reload(entry.entry_id)
    await hass.async_block_till_done()
    assert entry.runtime_data.custom_settings == saved
