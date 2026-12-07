"""ETA states, Newton model, stall, per-minute curve, cook history (0.4.0)."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from datetime import timedelta
import itertools
import json
import math
from pathlib import Path
from typing import Any
from unittest.mock import patch

import pytest

pytest.importorskip("pytest_homeassistant_custom_component")

from pytest_homeassistant_custom_component.common import (
    MockConfigEntry,
    async_fire_time_changed,
)
from test_integration import MILLIS, _device_id, _setup, _state, _status
from test_session import T0, _attach_authenticated, _session, _temp_frame
import voluptuous as vol

from custom_components.inkbird_thermometer import coordinator as coord_mod
from custom_components.inkbird_thermometer.const import (
    CHAR_STATUS,
    CHAR_TEMPERATURE,
    DOMAIN,
    RESPONSE_TIMEOUT,
    history_storage_key,
    session_storage_key,
)
from custom_components.inkbird_thermometer.diagnostics import (
    async_get_config_entry_diagnostics,
)
from custom_components.inkbird_thermometer.protocol import (
    BIT_PROBE_CHARGING,
    BIT_PROBE_CONNECTED,
    MODE_HIGH,
    MODE_LOW,
)
from custom_components.inkbird_thermometer.session import (
    COMPLETE_MIN_DURATION,
    CURVE_MAX_POINTS,
    ETA_HOLD,
    ETA_MIN_RISE,
    ETA_MIN_SPAN,
    ETA_STALE_AFTER,
    HISTORY_MAX_COOKS,
    STALL_CONFIRM,
    STALL_CONFIRM_MIN_RATE,
    STALL_ENTER_FRACTION,
    STALL_EXIT_GAP,
    STALL_EXIT_RATE,
    STALL_MAX_DROP,
    STALL_MAX_GAP,
    STALL_MIN_GOAL_GAP,
    STALL_MIN_RATE,
    STALL_TEMP_MAX,
    STALL_NEWTON_FRACTION,
    STALL_PLATEAU_RATE,
    CookSession,
    CookTracker,
    Peak,
    StallState,
    add_curve_point,
    append_history,
    curve_from_data,
    curve_rate,
    eta_state,
    history_record,
    lowered_start,
    newton_remaining,
    peak_rate,
    rise_index,
    rise_threshold,
    stall_condition,
    update_stall,
)
from homeassistant.const import STATE_UNAVAILABLE, STATE_UNKNOWN
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError
from homeassistant.util import dt as dt_util
from homeassistant.util.unit_system import US_CUSTOMARY_SYSTEM

ETA = "sensor.int_11i_b_cook_eta"
FINISH = "sensor.int_11i_b_estimated_finish"
OVEN = "number.int_11i_b_oven_temperature"
ALARM_EVENT = "event.int_11i_b_alarm"

BRISKET = 9  # beef_brisket
STEAK = 1  # beef: same table as the retired steaks (index 8)
CUSTOM = 26


@pytest.fixture
def clock():
    """The clock of the auth test vector (as in test_integration)."""
    with patch.object(coord_mod.time, "time_ns", return_value=MILLIS * 1_000_000):
        yield


def _ramp(rate_per_min: float, seconds: int, step: int = 5, start: float = 30.0):
    t0 = T0.timestamp()
    return [
        (t0 + t, start + rate_per_min * t / 60) for t in range(0, seconds + 1, step)
    ]


# ------------------------------------------------------------ ETA math


def test_constants() -> None:
    assert ETA_MIN_RISE == 6.0
    assert ETA_MIN_SPAN == 60.0
    assert STALL_ENTER_FRACTION == pytest.approx(1 / 3)
    assert STALL_EXIT_RATE == 0.1
    assert STALL_NEWTON_FRACTION == 0.5
    assert STALL_PLATEAU_RATE == 0.05
    assert STALL_MIN_RATE == -0.01
    assert STALL_MAX_GAP == 1.0
    assert STALL_EXIT_GAP == 1.5
    assert STALL_MIN_GOAL_GAP == 5.0
    assert STALL_TEMP_MAX == 85.0
    assert STALL_CONFIRM_MIN_RATE == -0.07
    assert STALL_MAX_DROP == 2.5
    assert ETA_STALE_AFTER == 300
    assert COMPLETE_MIN_DURATION == 600


def test_eta_needs_six_degrees_rise() -> None:
    s = _session(start_temperature=20.0)
    # 20 -> 25 deg C: 5 deg C above the start, enough data, but no number.
    assert eta_state(s, _ramp(1.0, 300, start=20.0)) == ("estimating", None, None)
    # 21 -> 26 deg C: 6 deg C above the start.
    state, finish, method = eta_state(s, _ramp(1.0, 300, start=21.0))
    assert state == "estimate" and method == "line"
    # 34 deg C left at 1 deg C/min from the newest reading (5 min).
    assert finish == T0 + timedelta(minutes=5 + 34)
    # Unknown start temperature: no estimate.
    assert eta_state(s.with_(start_temperature=None), _ramp(1.0, 300))[0] == (
        "estimating"
    )


def test_eta_needs_one_minute() -> None:
    """ETA_MIN_SPAN: 60 s of readings (0.5.0b2, was 120 s)."""
    s = _session(start_temperature=20.0)
    assert eta_state(s, _ramp(1.0, 59, start=30))[0] == "estimating"
    assert eta_state(s, _ramp(1.0, 60, start=30))[0] == "estimate"


def test_eta_states() -> None:
    s = _session(start_temperature=20.0)
    assert eta_state(None, _ramp(1.0, 300)) is None
    low_only = s.with_(mode=MODE_LOW, target=None, low=50.0)
    assert eta_state(low_only, _ramp(1.0, 300)) is None
    assert eta_state(s, []) == ("estimating", None, None)
    # More than 24 h away (ETA_MAX_REMAINING): no estimate.
    assert eta_state(s, _ramp(0.02, 300))[0] == "estimating"
    assert eta_state(s, _ramp(1.0, 300, start=60)) == ("done", None, None)
    # Stall overrides the estimate; done wins over a stale stall flag.
    assert eta_state(s, _ramp(1.0, 300), stalled=True) == ("stall", None, None)
    assert eta_state(s, _ramp(1.0, 300, start=61), stalled=True)[0] == "done"


def test_done_is_sticky() -> None:
    s = _session(start_temperature=20.0, reached_at=T0 + timedelta(minutes=30))
    # Reached once: done even though the probe reads 45 deg C now.
    assert eta_state(s, _ramp(-0.5, 300, start=47.5)) == ("done", None, None)
    assert eta_state(s, []) == ("done", None, None)
    assert eta_state(s, _ramp(1.0, 300), stalled=True)[0] == "done"


def _exponential(oven: float, start: float, tau: float, seconds: int, step: int = 10):
    """Newton heating: T(t) = oven - (oven - start) * exp(-t / tau)."""
    t0 = T0.timestamp()
    return [
        (t0 + t, oven - (oven - start) * math.exp(-t / tau))
        for t in range(0, seconds + 1, step)
    ]


def test_newton_against_analytic_curve() -> None:
    oven, start, tau, goal = 120.0, 20.0, 3600.0, 90.0
    # Up to T = 60 deg C: t = tau * ln(100 / 60).
    t_now = round(tau * math.log(100 / 60))
    readings = _exponential(oven, start, tau, t_now)[-31:]  # last 5 minutes
    t_last, v_last = readings[-1]
    analytic = tau * math.log((oven - v_last) / (oven - goal))
    peak = (oven - start) / tau  # rate at the start (deg C/s)
    s = _session(start_temperature=start, target=goal, oven_temperature=oven)
    del peak  # unused: Newton is chosen from the oven temperature, not from the rate
    state, finish, method = eta_state(s, readings)
    assert state == "estimate" and method == "newton"
    expected = dt_util.utc_from_timestamp(t_last + analytic)
    assert abs((finish - expected).total_seconds()) <= 180
    # The straight line misses by far (the rise keeps slowing down).
    state, line_finish, method = eta_state(s.with_(oven_temperature=None), readings)
    assert method == "line"
    assert (expected - line_finish).total_seconds() > 600


@pytest.mark.parametrize(
    ("oven", "goal", "tau"), [(120.0, 90.6, 3600.0), (200.0, 74.0, 1800.0)]
)
def test_line_or_newton_choice(oven: float, goal: float, tau: float) -> None:
    """Newton from the rise on while the oven temperature is above the goal
    (no wait for the inflection); else the straight line."""
    start = 20.0
    readings = _exponential(oven, start, tau, int(tau * 0.1))[-31:]  # early, T ~ 30
    s = _session(start_temperature=start, target=goal, oven_temperature=oven)
    assert eta_state(s, readings)[2] == "newton"
    assert eta_state(s.with_(oven_temperature=None), readings)[2] == "line"
    assert eta_state(s.with_(oven_temperature=goal), readings)[2] == "line"
    assert eta_state(s.with_(oven_temperature=goal - 10), readings)[2] == "line"
    # Never shorter than the straight line at the same rate.
    line = eta_state(s.with_(oven_temperature=None), readings)[1]
    assert eta_state(s, readings)[1] >= line


def test_newton_guards() -> None:
    assert newton_remaining(60, 90, 120, 0) is None
    assert newton_remaining(60, 90, 120, -0.01) is None
    assert newton_remaining(60, 90, 60, 0.01) is None  # oven at the probe
    assert newton_remaining(60, 90, 90, 0.01) is None  # oven at the goal
    assert newton_remaining(95, 90, 120, 0.01) is None  # past the goal
    assert newton_remaining(60, 90, 120, 60 / 3600) == pytest.approx(3600 * math.log(2))


# ------------------------------------------------------------ stall


def _curve(*phases: tuple[float, int], start: float = 30.0) -> list[tuple[int, float]]:
    """Per-minute curve from (deg C per minute, minutes) phases."""
    curve: list[tuple[int, float]] = [(0, start)]
    value = start
    for rate, minutes in phases:
        for _ in range(minutes):
            value += rate
            curve.append((curve[-1][0] + 60, round(value, 1)))
    return curve


def _run_stall(session: CookSession, curve: list[tuple[int, float]]) -> list[bool]:
    """Stall flag after each curve point, as the coordinator updates it."""
    state = StallState()
    flags = []
    for i in range(len(curve)):
        part = curve[: i + 1]
        state = update_stall(
            state, session, part, peak_rate(part, session.start_temperature)
        )
        flags.append(state.stalled)
    return flags


STALLED = StallState(stalled=True)


def _brisket(**kw: Any) -> CookSession:
    return _session(**({"food_index": BRISKET, "target": 91.0} | kw))


def _newton_curve(
    oven: float, start: float, tau_min: float, minutes: int
) -> list[tuple[int, float]]:
    """Per-minute curve of Newton heating (rounded like the coordinator)."""
    return [
        (m * 60, round(oven - (oven - start) * math.exp(-m / tau_min), 1))
        for m in range(minutes + 1)
    ]


def test_rates_from_curve() -> None:
    curve = _curve((0.5, 30), (0.05, 20))
    assert curve_rate(curve) * 60 == pytest.approx(0.05, abs=0.01)
    peak = peak_rate(curve, 20.0)
    assert peak.rate * 60 == pytest.approx(0.5, abs=0.01)
    # Mean temperature of the peak window (30 deg C at minute 0, 0.5/min).
    assert 30 < peak.temperature < 40
    assert curve_rate(curve[:9]) is None  # less than a 10-minute window
    assert peak_rate(curve, None) is None  # start temperature unknown


def test_peak_ignores_settling() -> None:
    """Windows before the 6 deg C rise do not count for the peak."""
    # Probe settles from 5 to 11 deg C in 3 minutes, then 0.2 deg C/min.
    curve = _curve((2.0, 3), (0.2, 40), start=5.0)
    assert rise_index(curve, 5.0) == 3
    first_window = [(t, v) for t, v in curve if t <= 600]
    raw = (first_window[-1][1] - first_window[0][1]) / 10
    assert raw > 0.5  # an ungated peak would see the settling
    assert peak_rate(curve, 5.0).rate * 60 == pytest.approx(0.2, abs=0.01)
    # No rise yet: no peak.
    assert peak_rate(curve[:3], 5.0) is None


def test_rise_counts_from_the_low() -> None:
    """Probe in warm air first, then into cold meat: the rise starts at the low."""
    curve = [(i * 60, v) for i, v in enumerate([20.0, 15.0, 13.0, 14.0, 17.0, 19.5])]
    # From the lowered start (13 deg C): 19 is the threshold, 19.5 is first.
    assert rise_index(curve, 13.0) == 5
    assert rise_index(curve[:5], 13.0) is None
    assert rise_index(curve, None) is None


def test_stall_enter_and_exit() -> None:
    # 30 -> 65 deg C at 0.5/min, plateau at 0.02/min, then 0.4/min again.
    curve = _curve((0.5, 70), (0.02, 40), (0.4, 30))
    flags = _run_stall(_brisket(), curve)
    first = flags.index(True)
    assert 75 < first < 105  # 10 confirmed minutes into the plateau
    assert all(flags[first:110])  # held through the plateau
    assert not flags[-1]  # left once the rise is back above half the peak
    last = len(flags) - 1 - flags[::-1].index(True)
    assert 110 < last < 120
    # One entry only.
    assert sum(1 for a, b in itertools.pairwise(flags) if b and not a) == 1


def test_stall_needs_ten_consecutive_minutes() -> None:
    """F: the stall shows only after STALL_CONFIRM minutes of the condition."""
    assert STALL_CONFIRM == 10
    session = _brisket()
    curve = _curve((0.5, 70), (0.02, 40))
    conditions = [
        stall_condition(session, curve[: i + 1], peak_rate(curve[: i + 1], 20.0))
        for i in range(len(curve))
    ]
    first = conditions.index(True)
    assert all(conditions[first : first + STALL_CONFIRM])
    flags = _run_stall(session, curve)
    assert flags.index(True) == first + STALL_CONFIRM - 1
    # Pending while confirming (the ETA holds its last estimate meanwhile).
    part = curve[: first + 1]
    state = update_stall(StallState(), session, part, peak_rate(part, 20.0))
    assert state == StallState(count=1) and state.pending
    # One minute without the condition starts the count again.
    flat = _curve((0.5, 70), (0.0, 20))
    rising = _curve((0.5, 70), (0.0, 18), (0.5, 2))
    assert update_stall(
        StallState(count=STALL_CONFIRM - 1), session, flat, peak_rate(flat, 20.0)
    ).stalled
    assert update_stall(
        StallState(count=STALL_CONFIRM - 2), session, flat, peak_rate(flat, 20.0)
    ) == StallState(count=STALL_CONFIRM - 1)
    assert (
        update_stall(
            StallState(count=STALL_CONFIRM - 1), session, rising, peak_rate(rising, 20.0)
        )
        == StallState()
    )


def test_stall_hysteresis() -> None:
    # Plateau at 0.07/min: between the plateau rate (0.05) and the exit
    # rate (0.1). Not stalled: it does not enter.
    between = _curve((0.5, 70), (0.07, 30))
    assert not any(_run_stall(_brisket(), between))
    # Stalled: it holds.
    session = _brisket()
    state = STALLED
    for i in range(80, len(between)):
        part = between[: i + 1]
        state = update_stall(state, session, part, peak_rate(part, 20.0))
    assert state.stalled
    # Above 85 deg C the stall ends whatever the rate.
    hot = _curve((0.5, 70), (0.02, 30), start=56)  # plateau at ~91 deg C
    assert not update_stall(STALLED, session, hot, peak_rate(hot, 20.0)).stalled
    # A falling probe (pulled, resting) ends it too: more than 1.5 deg C
    # below the cook's maximum; 1 deg C below holds.
    falling = _curve((0.5, 70), (0.02, 20), (-0.1, 16))
    assert not update_stall(STALLED, session, falling, peak_rate(falling, 20.0)).stalled
    dipping = _curve((0.5, 70), (0.02, 20), (-0.1, 10))
    assert update_stall(STALLED, session, dipping, peak_rate(dipping, 20.0)).stalled
    # Not a large food any more (food changed on the device).
    plateau = _curve((0.5, 70), (0.02, 20))
    assert update_stall(STALLED, session, plateau, peak_rate(plateau, 20.0)).stalled
    steak = session.with_(food_index=STEAK)
    assert not update_stall(STALLED, steak, plateau, peak_rate(plateau, 20.0)).stalled


def test_no_stall_cases() -> None:
    curve = _curve((0.5, 70), (0.02, 40))
    assert any(_run_stall(_brisket(), curve))
    assert any(_run_stall(_session(food_index=CUSTOM, target=95.0), curve))
    # Not a large food.
    assert not any(_run_stall(_session(food_index=STEAK, target=91.0), curve))
    # No food known.
    assert not any(_run_stall(_session(target=91.0), curve))
    # Plateau below 60 deg C (30 + 25 = 55) and above 85 deg C.
    low = _curve((0.5, 50), (0.02, 40))
    assert not any(_run_stall(_brisket(), low))
    high = _curve((0.5, 110), (0.02, 40))
    assert not any(_run_stall(_brisket(target=95.0), high))
    # Goal less than 5 deg C above the plateau (~65.8 deg C), or no goal.
    assert not any(_run_stall(_brisket(target=69.5), curve))
    assert any(_run_stall(_brisket(target=71.5), curve))
    assert not any(_run_stall(_brisket(mode=MODE_LOW, target=None, low=50.0), curve))
    # Peak below 0.1 deg C/min: a slow cook, not a stall.
    slow = _curve((0.06, 300), (0.01, 40), start=50.0)
    assert not any(_run_stall(_brisket(), slow))
    assert not update_stall(STALLED, None, curve, Peak(0.01, 50.0)).stalled
    # Plateau at 0.06 deg C/min: below a third of the peak, but not flat.
    not_flat = _curve((0.5, 70), (0.06, 40))
    assert not any(_run_stall(_brisket(), not_flat))


def test_no_stall_sous_vide() -> None:
    """Water bath at 65 deg C: the probe creeps up close to its goal."""
    curve = _curve((0.5, 60), (0.02, 60))  # 30 -> 60, then 60 -> 61.2
    assert not any(_run_stall(_session(food_index=CUSTOM, target=65.0), curve))


def test_no_stall_newton_heating() -> None:
    """Normal heating in a 105 deg C oven slows down; that is no stall."""
    # tau 200 min: at 75 deg C the rise is a third of the peak (the old
    # criterion stalled here), but still 0.15 deg C/min.
    fast = _newton_curve(105.0, 5.0, 200, 290)
    assert fast[-1][1] > 80
    assert not any(_run_stall(_brisket(start_temperature=5.0), fast))
    # tau 600 min: below 0.05 deg C/min between 60 and 80 deg C. Without an
    # oven temperature that looks like a stall; with it, Newton expects
    # exactly this rate, so it is none.
    slow = _newton_curve(105.0, 5.0, 600, 860)
    peak = peak_rate(slow, 5.0)
    band = [i for i, (_, v) in enumerate(slow) if 60 <= v <= 80]
    session = _brisket(start_temperature=5.0)
    assert any(stall_condition(session, slow[: i + 1], peak) for i in band)
    with_oven = session.with_(oven_temperature=105.0)
    assert not any(stall_condition(with_oven, slow[: i + 1], peak) for i in band)


def test_real_stall_with_oven() -> None:
    """A plateau far below Newton's expectation stays a stall with an oven."""
    curve = _curve((0.5, 70), (0.02, 40))
    assert any(_run_stall(_brisket(oven_temperature=110.0), curve))


def test_no_stall_while_probe_drops() -> None:
    session = _brisket()
    # Falling probe: pulled out of the meat or resting.
    assert not any(_run_stall(session, _curve((0.5, 70), (-0.5, 20))))
    # A slow fall: once the 10-minute window lies in it, never a stall (the
    # turn itself can pass through a flat window for a minute).
    slow = _run_stall(session, _curve((0.5, 70), (-0.1, 30)))
    assert not any(slow[81:])
    # Flat plateau (a stall) ...
    flat = _curve((0.5, 70), (0.0, 20))
    peak = peak_rate(flat, 20.0)
    assert stall_condition(session, flat, peak)
    # ... but with the probe pulled and re-seated in the last 10 minutes
    # (mid-window, so the rate itself stays flat).
    reseated = list(flat)
    reseated[-6] = (flat[-6][0], 62.0)
    assert curve_rate(reseated) == pytest.approx(0, abs=1e-9)
    assert not stall_condition(session, reseated, peak)
    # A drop of 2.5 deg C or less is noise.
    small = list(flat)
    small[-6] = (flat[-6][0], 62.5)
    assert stall_condition(session, small, peak)


# ------------------------------------------------------------ curve, history


def test_curve_helpers() -> None:
    curve: list[tuple[int, float]] = []
    for i in range(CURVE_MAX_POINTS + 5):
        add_curve_point(curve, i * 60, 20.04)
    assert len(curve) == CURVE_MAX_POINTS
    assert curve[0] == (300, 20.0)
    assert curve_from_data([[0, 20.5], [60, "21"]]) == [(0, 20.5), (60, 21.0)]
    assert curve_from_data(None) == []
    assert curve_from_data([[0]]) == []
    assert curve_from_data("x") == []
    # Only [offset, deg C] pairs (lists or tuples).
    assert curve_from_data([(0, 20.5)]) == [(0, 20.5)]
    assert curve_from_data(["12"]) == []
    assert curve_from_data([{"a": 0, "b": 1}]) == []
    assert curve_from_data([[0, 20.5], [60, 21.0, 1]]) == []


def test_history_record_and_cap() -> None:
    s = _brisket(doneness_index=5, oven_temperature=120.0)
    curve = [(i * 60, 30.0 + i) for i in range(5)]
    ended = T0 + timedelta(hours=2)
    record = history_record(
        s, curve, ended=ended, last_temperature=40.0, stall_seen=True
    )
    assert record == {
        "started": T0.isoformat(),
        "ended": ended.isoformat(),
        "duration_s": 7200,
        "time_to_goal_s": None,
        "food": "brisket",
        "doneness": None,
        "mode": MODE_HIGH,
        "target": 91.0,
        "low": None,
        "oven_temperature": 120.0,
        "start_temperature": 20.0,
        "reached_goal": False,
        "complete": False,
        "stall_seen": True,
        "curve": [[i * 60, 30.0 + i] for i in range(5)],
    }
    # The last reading counts for the goal.
    assert history_record(
        s, curve, ended=ended, last_temperature=91.0, stall_seen=False
    )["reached_goal"]
    # Goal reached after 90 minutes: complete.
    reached = s.with_(reached_at=T0 + timedelta(minutes=90))
    record = history_record(
        reached, curve, ended=ended, last_temperature=85.0, stall_seen=False
    )
    assert record["reached_goal"] and record["complete"]
    assert record["time_to_goal_s"] == 5400
    # Shorter than 10 minutes: stored, but not complete.
    short = history_record(
        reached.with_(reached_at=T0 + timedelta(minutes=5)),
        curve,
        ended=T0 + timedelta(minutes=9),
        last_temperature=95.0,
        stall_seen=False,
    )
    assert short["reached_goal"] and not short["complete"]
    assert short["duration_s"] == 540
    assert (
        history_record(
            s, curve[:4], ended=ended, last_temperature=None, stall_seen=False
        )
        is None
    )
    history: list[dict[str, Any]] = []
    for i in range(HISTORY_MAX_COOKS + 5):
        history = append_history(history, {"n": i})
    assert len(history) == HISTORY_MAX_COOKS
    assert history[0] == {"n": 5} and history[-1] == {"n": HISTORY_MAX_COOKS + 4}


# ------------------------------------------------------------ Home Assistant


def _feed(
    hass: HomeAssistant,
    coord: coord_mod.InkbirdCoordinator,
    freezer,
    value: Callable[[int], float],
    seconds: int,
    step: int = 30,
) -> None:
    """A reading every ``step`` seconds, ``value(elapsed)`` in deg C."""
    for elapsed in range(step, seconds + 1, step):
        freezer.tick(step)
        coord.handle_notification(CHAR_TEMPERATURE, _temp_frame(value(elapsed)))


async def _start(
    hass: HomeAssistant, entry: MockConfigEntry, freezer, **data: Any
) -> coord_mod.InkbirdCoordinator:
    freezer.move_to(T0)
    coord = await _setup(hass, entry)
    _attach_authenticated(coord)
    coord.handle_notification(CHAR_TEMPERATURE, _temp_frame(40.0))
    await hass.services.async_call(
        DOMAIN,
        "start_cook",
        {"device_id": _device_id(hass, entry), **data},
        blocking=True,
    )
    await hass.async_block_till_done()
    return coord


async def test_stall_event_fires_once(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    coord = await _start(hass, entry, freezer, target=95, food_index=CUSTOM)
    events: list[str] = []
    coord.async_add_alarm_listener(events.append)
    # 40 -> 65 deg C at 1 deg C/min, then a plateau at 0.02 deg C/min.
    _feed(hass, coord, freezer, lambda t: 40 + t / 60, 25 * 60)
    _feed(hass, coord, freezer, lambda t: 65 + 0.02 * t / 60, 30 * 60)
    await hass.async_block_till_done()
    assert events == ["stall"]
    assert coord.stalled and coord.stall_seen
    assert _state(hass, ETA) == "stall"
    assert "method" not in hass.states.get(ETA).attributes
    assert _state(hass, FINISH) == STATE_UNKNOWN
    state = hass.states.get(ALARM_EVENT)
    assert state is not None and state.attributes["event_type"] == "stall"
    # The rise comes back: the stall ends without an event.
    _feed(hass, coord, freezer, lambda t: 65.6 + t / 60, 10 * 60)
    await hass.async_block_till_done()
    assert not coord.stalled
    assert events == ["stall"]
    assert _state(hass, ETA) == "estimate"
    assert hass.states.get(ETA).attributes["method"] == "line"
    # A second plateau shows as state, but the event fired once per cook.
    _feed(hass, coord, freezer, lambda t: 75.6 + 0.02 * t / 60, 30 * 60)
    await hass.async_block_till_done()
    assert coord.stalled
    assert _state(hass, ETA) == "stall"
    assert events == ["stall"]


async def test_steak_never_stalls(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    coord = await _start(hass, entry, freezer, food_index=STEAK, doneness=5)
    events: list[str] = []
    coord.async_add_alarm_listener(events.append)
    _feed(hass, coord, freezer, lambda t: 40 + t / 60, 25 * 60)
    _feed(hass, coord, freezer, lambda t: 65 + 0.02 * t / 60, 30 * 60)
    await hass.async_block_till_done()
    assert events == []
    # Goal 71.1 deg C, the rise slowed to 0.02 deg C/min at 65: the curve
    # model (0.5.0b5) puts the asymptote near 65, below the goal - "the goal
    # may not be reached", with the asymptote; no stall for a steak.
    state = hass.states.get(ETA)
    assert state.state == "unreachable"
    assert state.attributes["method"] == "curve"
    assert 64 < state.attributes["asymptote"] < 71.1
    assert _state(hass, FINISH) == STATE_UNKNOWN


async def test_curve_saved_delayed_and_restored(
    hass: HomeAssistant, entry, no_ble, clock, freezer, hass_storage
) -> None:
    coord = await _start(hass, entry, freezer, target=60)
    key = session_storage_key(entry.entry_id)
    assert hass_storage[key]["data"]["curve"] == []
    _feed(hass, coord, freezer, lambda t: 40 + t / 60, 5 * 60 + 30)
    assert len(coord.curve) == 5
    # Written after the delay (async_delay_save), not with every point.
    freezer.tick(61)
    async_fire_time_changed(hass)
    await hass.async_block_till_done()
    stored = hass_storage[key]["data"]
    assert stored["curve"] == [[o, v] for o, v in coord.curve]
    assert stored["stalled"] is False
    assert stored["session"]["started"] == T0.isoformat()


async def test_curve_restored_after_restart(
    hass: HomeAssistant, entry: MockConfigEntry, no_ble, hass_storage
) -> None:
    session = _brisket(oven_temperature=110.0)
    curve = [[i * 60, 30.0 + 0.5 * i] for i in range(30)]
    hass_storage[session_storage_key(entry.entry_id)] = {
        "version": 1,
        "minor_version": 1,
        "key": session_storage_key(entry.entry_id),
        "data": {
            "session": session.as_dict(),
            "curve": curve,
            "stalled": True,
            "stall_seen": True,
        },
    }
    coord = await _setup(hass, entry)
    assert coord.session == session
    assert coord.curve == [(o, v) for o, v in curve]
    assert coord.peak_rate * 60 == pytest.approx(0.5)
    assert coord.stalled and coord.stall_seen
    assert _state(hass, OVEN) == "110.0"  # available without a connection


@pytest.mark.parametrize(
    ("oven", "goal", "expected"),
    [(120.0, 90.6, "newton"), (200.0, 74.0, "newton"), (None, 90.6, "line")],
)
async def test_newton_from_the_rise_and_after_0_5_1b1_restore(
    hass: HomeAssistant,
    entry: MockConfigEntry,
    no_ble,
    freezer,
    hass_storage,
    oven: float | None,
    goal: float,
    expected: str,
) -> None:
    """A cook stored by 0.5.1b1 (``newton`` false, still on the rise, the
    oven temperature set) estimates with Newton at once after the update.
    The inflection decides nothing; without an oven temperature: the line."""
    session = _session(start_temperature=40.0, target=goal, oven_temperature=oven)
    curve = [[i * 60, 40.0 + 0.5 * i] for i in range(30)]
    hass_storage[session_storage_key(entry.entry_id)] = {
        "version": 1,
        "minor_version": 1,
        "key": session_storage_key(entry.entry_id),
        "data": {"session": session.as_dict(), "curve": curve, "newton": False},
    }
    freezer.move_to(T0 + timedelta(minutes=30))
    coord = await _setup(hass, entry)
    _attach_authenticated(coord)
    _feed(hass, coord, freezer, lambda t: 55.0 + 0.5 * t / 60, 6 * 60)
    await hass.async_block_till_done()
    assert hass.states.get(ETA).state == "estimate"
    assert hass.states.get(ETA).attributes["method"] == expected
    # The oven temperature cleared: the line again, as before.
    await hass.services.async_call(
        "number", "set_value", {"entity_id": OVEN, "value": 0}, blocking=True
    )
    await hass.async_block_till_done()
    assert hass.states.get(ETA).attributes["method"] == "line"


@pytest.mark.parametrize(
    ("oven", "method", "shown"),
    [
        (120.0, "line", False),  # 0.5.1b1 line estimate, oven above goal: dropped
        (120.0, "newton", True),  # a held Newton estimate stays
        (None, "line", True),  # no oven temperature: unchanged
    ],
)
async def test_held_line_estimate_dropped_on_restore_with_oven(
    hass: HomeAssistant,
    entry: MockConfigEntry,
    no_ble,
    freezer,
    hass_storage,
    oven: float | None,
    method: str,
    shown: bool,
) -> None:
    """After a restore the held line estimate of 0.5.1b1 must not show while
    the oven temperature is above the goal: ``estimating`` until Newton has
    data. Held Newton estimates and the no-oven case keep showing."""
    session = _session(start_temperature=40.0, target=90.6, oven_temperature=oven)
    curve = [[i * 60, 40.0 + 0.5 * i] for i in range(30)]
    now = T0 + timedelta(minutes=30)
    held = {
        "finish": (now + timedelta(minutes=90)).isoformat(),
        "method": method,
        "at": now.timestamp() - 20,
    }
    hass_storage[session_storage_key(entry.entry_id)] = {
        "version": 1,
        "minor_version": 1,
        "key": session_storage_key(entry.entry_id),
        "data": {
            "session": session.as_dict(),
            "curve": curve,
            "newton": False,
            "held_eta": held,
        },
    }
    freezer.move_to(now)
    coord = await _setup(hass, entry)
    _attach_authenticated(coord)
    if shown:
        assert hass.states.get(ETA).state == "estimate"
        assert hass.states.get(ETA).attributes["method"] == method
    else:
        assert hass.states.get(ETA).state == "estimating"
        assert hass.states.get(ETA).attributes.get("method") is None
        assert _state(hass, FINISH) == STATE_UNAVAILABLE  # no line value
        _feed(hass, coord, freezer, lambda t: 55.0 + 0.5 * t / 60, 6 * 60)
        await hass.async_block_till_done()
        assert hass.states.get(ETA).state == "estimate"
        assert hass.states.get(ETA).attributes["method"] == "newton"


async def test_old_stored_session_loads(
    hass: HomeAssistant, entry: MockConfigEntry, no_ble, hass_storage
) -> None:
    """0.3 data: no oven temperature in the session, no curve, no stall."""
    old = _session(food_index=1).as_dict()
    del old["oven_temperature"]
    hass_storage[session_storage_key(entry.entry_id)] = {
        "version": 1,
        "minor_version": 1,
        "key": session_storage_key(entry.entry_id),
        "data": {"session": old},
    }
    coord = await _setup(hass, entry)
    assert coord.session == _session(food_index=1)
    assert coord.session.oven_temperature is None
    assert coord.curve == [] and coord.peak_rate is None
    assert not coord.stalled
    assert _state(hass, OVEN) == STATE_UNKNOWN


async def test_oven_number_set_and_clear(
    hass: HomeAssistant, entry, no_ble, clock, freezer, hass_storage
) -> None:
    freezer.move_to(T0)
    coord = await _setup(hass, entry)
    _attach_authenticated(coord)
    assert _state(hass, OVEN) == STATE_UNAVAILABLE  # no session
    await hass.services.async_call(
        DOMAIN,
        "start_cook",
        {"device_id": _device_id(hass, entry), "target": 60},
        blocking=True,
    )
    await hass.async_block_till_done()
    assert _state(hass, OVEN) == STATE_UNKNOWN
    written = len(coord._client.device.written)
    await hass.services.async_call(
        "number", "set_value", {"entity_id": OVEN, "value": 150}, blocking=True
    )
    await hass.async_block_till_done()
    assert coord.session.oven_temperature == 150.0
    assert _state(hass, OVEN) == "150.0"
    assert len(coord._client.device.written) == written  # not sent to the device
    key = session_storage_key(entry.entry_id)
    assert hass_storage[key]["data"]["session"]["oven_temperature"] == 150.0
    await hass.services.async_call(
        "number", "set_value", {"entity_id": OVEN, "value": 0}, blocking=True
    )
    await hass.async_block_till_done()
    assert coord.session.oven_temperature is None
    assert _state(hass, OVEN) == STATE_UNKNOWN


async def test_start_cook_with_oven_temperature(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    coord = await _start(hass, entry, freezer, target=60, oven_temperature=120)
    assert coord.session.oven_temperature == 120.0
    assert _state(hass, OVEN) == "120.0"
    # A target change keeps it; a new start_cook without it clears it.
    await hass.services.async_call(
        "number",
        "set_value",
        {"entity_id": "number.int_11i_b_target_temperature", "value": 65},
        blocking=True,
    )
    assert coord.session.oven_temperature == 120.0
    await hass.services.async_call(
        DOMAIN,
        "start_cook",
        {"device_id": _device_id(hass, entry), "target": 60},
        blocking=True,
    )
    assert coord.session.oven_temperature is None
    with pytest.raises(vol.Invalid):
        await hass.services.async_call(
            DOMAIN,
            "start_cook",
            {
                "device_id": _device_id(hass, entry),
                "target": 60,
                "oven_temperature": 20,
            },
            blocking=True,
        )


async def test_eta_newton_in_home_assistant(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    """Exponential heating towards a 120 deg C oven: the ETA switches to Newton."""
    coord = await _start(hass, entry, freezer, target=90, oven_temperature=120)
    tau = 3600.0

    def temp(t: int) -> float:
        return 120 - 80 * math.exp(-t / tau)  # starts at 40 deg C

    _feed(hass, coord, freezer, temp, 40 * 60)
    await hass.async_block_till_done()
    state = hass.states.get(ETA)
    assert state.state == "estimate"
    assert state.attributes["method"] == "newton"
    now = 40 * 60
    analytic = tau * math.log((120 - temp(now)) / (120 - 90))
    finish = dt_util.parse_datetime(_state(hass, FINISH))
    expected = T0 + timedelta(seconds=now + analytic)
    assert abs((finish - expected).total_seconds()) <= 180


async def test_history_written_on_finish(
    hass: HomeAssistant, entry, no_ble, clock, freezer, hass_storage
) -> None:
    coord = await _start(
        hass, entry, freezer, target=60, food_index=STEAK, oven_temperature=150
    )
    _feed(hass, coord, freezer, lambda t: 40 + t / 60, 6 * 60 + 30)
    await hass.services.async_call(
        DOMAIN, "finish_cook", {"device_id": _device_id(hass, entry)}, blocking=True
    )
    await hass.async_block_till_done()
    assert coord.session is None and coord.curve == []
    cooks = hass_storage[history_storage_key(entry.entry_id)]["data"]["cooks"]
    assert len(cooks) == 1
    record = cooks[0]
    assert record["food"] == "beef_steak"
    assert record["target"] == 60.0
    assert record["oven_temperature"] == 150.0
    assert record["start_temperature"] == 40.0
    assert record["reached_goal"] is False
    assert record["stall_seen"] is False
    assert record["duration_s"] == 6 * 60 + 30
    # The minute in progress (6:00-6:30) is flushed when the cook ends.
    assert len(record["curve"]) == 7
    assert record["started"] == T0.isoformat()

    diag = await async_get_config_entry_diagnostics(hass, entry)
    assert diag["cook_history"]["count"] == 1
    assert "curve" not in diag["cook_history"]["last"]
    assert diag["cook_history"]["last"]["curve_points"] == 7
    assert diag["cook_history"]["last"]["food"] == "beef_steak"

    # A short cook (accidental start) is not stored.
    await hass.services.async_call(
        DOMAIN,
        "start_cook",
        {"device_id": _device_id(hass, entry), "target": 60},
        blocking=True,
    )
    _feed(hass, coord, freezer, lambda t: 40 + t / 60, 3 * 60)
    await hass.services.async_call(
        DOMAIN, "finish_cook", {"device_id": _device_id(hass, entry)}, blocking=True
    )
    await hass.async_block_till_done()
    assert len(coord.cook_history) == 1


async def test_history_on_replacement_and_cap(
    hass: HomeAssistant, entry: MockConfigEntry, no_ble, clock, freezer, hass_storage
) -> None:
    key = history_storage_key(entry.entry_id)
    hass_storage[key] = {
        "version": 1,
        "minor_version": 1,
        "key": key,
        "data": {"cooks": [{"n": i} for i in range(HISTORY_MAX_COOKS)]},
    }
    coord = await _start(hass, entry, freezer, target=60)
    assert len(coord.cook_history) == HISTORY_MAX_COOKS
    _feed(hass, coord, freezer, lambda t: 40 + t / 60, 6 * 60 + 30)
    # A new start_cook ends the running cook: recorded.
    await hass.services.async_call(
        DOMAIN,
        "start_cook",
        {"device_id": _device_id(hass, entry), "target": 70},
        blocking=True,
    )
    await hass.async_block_till_done()
    cooks = hass_storage[key]["data"]["cooks"]
    assert len(cooks) == HISTORY_MAX_COOKS
    assert cooks[0] == {"n": 1}
    assert cooks[-1]["target"] == 60.0
    assert coord.curve == []
    assert coord.session.target == 70.0


# ------------------------------------------------------------ 0.4.0 review fixes

# ff01 while the probe sits in the station: no value (marker 0x7ffe).
NO_VALUE = (0x7FFE).to_bytes(2, "little") + b"\x00"


async def test_removal_during_cook_leaves_no_file(
    hass: HomeAssistant, entry, no_ble, clock, freezer, hass_storage
) -> None:
    coord = await _start(hass, entry, freezer, target=91, food_index=BRISKET)
    _feed(hass, coord, freezer, lambda t: 40 + t / 60, 5 * 60 + 30)
    key = session_storage_key(entry.entry_id)
    assert len(coord.curve) == 5  # a delayed write of the curve is pending
    await hass.config_entries.async_remove(entry.entry_id)
    await hass.async_block_till_done()
    assert key not in hass_storage
    freezer.tick(70)
    async_fire_time_changed(hass)
    await hass.async_block_till_done()
    assert key not in hass_storage
    assert history_storage_key(entry.entry_id) not in hass_storage


async def test_reload_does_not_resurrect_ended_session(
    hass: HomeAssistant, entry, no_ble, clock, freezer, hass_storage
) -> None:
    coord = await _start(hass, entry, freezer, target=91, food_index=BRISKET)
    _feed(hass, coord, freezer, lambda t: 40 + t / 60, 5 * 60 + 30)
    key = session_storage_key(entry.entry_id)
    # Unload writes the session at once (the delayed write is cancelled).
    assert await hass.config_entries.async_reload(entry.entry_id)
    await hass.async_block_till_done()
    assert hass_storage[key]["data"]["curve"] == [[o, v] for o, v in coord.curve]
    new = entry.runtime_data
    assert new is not coord and new.session == coord.session
    _attach_authenticated(new)
    await hass.services.async_call(
        DOMAIN, "finish_cook", {"device_id": _device_id(hass, entry)}, blocking=True
    )
    await hass.async_block_till_done()
    freezer.tick(70)
    async_fire_time_changed(hass)
    await hass.async_block_till_done()
    assert hass_storage[key]["data"]["session"] is None
    assert await hass.config_entries.async_reload(entry.entry_id)
    await hass.async_block_till_done()
    assert entry.runtime_data.session is None


async def test_done_sticky_and_reached_at(
    hass: HomeAssistant, entry, no_ble, clock, freezer, hass_storage
) -> None:
    coord = await _start(hass, entry, freezer, target=50)
    assert _state(hass, ETA) == "estimating"
    assert "reached_at" not in (hass.states.get(ETA).attributes)
    # 40 -> 50 deg C at 1 deg C/min: 50 is read after 10 minutes.
    _feed(hass, coord, freezer, lambda t: 40 + t / 60, 10 * 60)
    await hass.async_block_till_done()
    reached = T0 + timedelta(minutes=10)
    assert coord.session.reached_at == reached
    assert _state(hass, ETA) == "done"
    assert hass.states.get(ETA).attributes["reached_at"] == reached.isoformat()
    key = session_storage_key(entry.entry_id)
    assert hass_storage[key]["data"]["session"]["reached_at"] == reached.isoformat()
    # Taken out to rest: the temperature falls, the cook stays done.
    _feed(hass, coord, freezer, lambda t: 50 - t / 60, 5 * 60)
    await hass.async_block_till_done()
    assert _state(hass, ETA) == "done"
    assert coord.session.reached_at == reached
    # A lower goal keeps it; a goal above the current 45 deg C clears it.
    await hass.services.async_call(
        "number",
        "set_value",
        {"entity_id": "number.int_11i_b_target_temperature", "value": 48},
        blocking=True,
    )
    assert coord.session.reached_at == reached
    await hass.services.async_call(
        "number",
        "set_value",
        {"entity_id": "number.int_11i_b_target_temperature", "value": 60},
        blocking=True,
    )
    await hass.async_block_till_done()
    assert coord.session.reached_at is None
    assert _state(hass, ETA) != "done"
    assert "reached_at" not in hass.states.get(ETA).attributes


async def test_history_times_from_readings(
    hass: HomeAssistant, entry, no_ble, clock, freezer, hass_storage
) -> None:
    coord = await _start(hass, entry, freezer, target=50, food_index=STEAK)
    _feed(hass, coord, freezer, lambda t: 40 + t / 60, 12 * 60)
    # Thermometer off for 20 minutes before the cook is finished.
    freezer.tick(20 * 60)
    await hass.services.async_call(
        DOMAIN, "finish_cook", {"device_id": _device_id(hass, entry)}, blocking=True
    )
    await hass.async_block_till_done()
    record = hass_storage[history_storage_key(entry.entry_id)]["data"]["cooks"][-1]
    assert record["ended"] == (T0 + timedelta(minutes=12)).isoformat()
    assert record["duration_s"] == 12 * 60
    assert record["time_to_goal_s"] == 10 * 60
    assert record["reached_goal"] is True
    assert record["complete"] is True
    assert len(record["curve"]) == 13  # 12 full minutes + the one in progress


async def test_curve_skips_probe_in_station(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    coord = await _start(hass, entry, freezer, target=60)
    _feed(hass, coord, freezer, lambda t: 40 + t / 60, 3 * 60 + 30)
    assert len(coord.curve) == 3
    # Probe back in the station: no value, or a value with the charging bit.
    coord.handle_notification(
        CHAR_STATUS, _status(BIT_PROBE_CONNECTED, BIT_PROBE_CHARGING)
    )
    freezer.tick(30)
    coord.handle_notification(CHAR_TEMPERATURE, NO_VALUE)
    _feed(hass, coord, freezer, lambda t: 25.0, 10 * 60)
    assert len(coord.curve) == 3
    assert coord.tracker.readings[-1][1] == pytest.approx(43.5, abs=0.1)
    # Out again: the curve goes on (the minute in progress is completed).
    coord.handle_notification(CHAR_STATUS, _status(BIT_PROBE_CONNECTED))
    _feed(hass, coord, freezer, lambda t: 44.0, 2 * 60)
    # No points for the minutes in the station (3:30 to 14:00).
    assert [o // 60 for o, _ in coord.curve] == [0, 1, 2, 3, 14, 15]
    assert all(v > 40 for _, v in coord.curve)


async def test_new_session_clears_readings(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    coord = await _start(hass, entry, freezer, target=60)
    _feed(hass, coord, freezer, lambda t: 40 + t / 60, 10 * 60)
    assert _state(hass, ETA) == "estimate"
    await hass.services.async_call(
        DOMAIN,
        "start_cook",
        {"device_id": _device_id(hass, entry), "target": 70},
        blocking=True,
    )
    await hass.async_block_till_done()
    assert len(coord.tracker.readings) == 0
    assert coord.session.start_temperature == 50.0
    assert _state(hass, ETA) == "estimating"


async def test_start_temperature_follows_cold_probe(
    hass: HomeAssistant, entry, no_ble, clock, freezer, hass_storage
) -> None:
    """Cook started with the probe in the station, then put into cold meat."""
    freezer.move_to(T0)
    coord = await _setup(hass, entry)
    _attach_authenticated(coord)
    coord.handle_notification(
        CHAR_STATUS, _status(BIT_PROBE_CONNECTED, BIT_PROBE_CHARGING)
    )
    coord.handle_notification(CHAR_TEMPERATURE, NO_VALUE)
    assert _state(hass, "sensor.int_11i_b_temperature") == STATE_UNKNOWN
    await hass.services.async_call(
        DOMAIN,
        "start_cook",
        {"device_id": _device_id(hass, entry), "target": 60},
        blocking=True,
    )
    await hass.async_block_till_done()
    assert coord.session.start_temperature is None
    # Out of the station: 22 deg C in the air, then down to 5 in the meat.
    coord.handle_notification(CHAR_STATUS, _status(BIT_PROBE_CONNECTED))
    _feed(hass, coord, freezer, lambda t: max(5.0, 22.0 - t / 20), 8 * 60)
    assert coord.session.start_temperature == 5.0
    # Rising again: 6 deg C above the low fixes the start.
    _feed(hass, coord, freezer, lambda t: 5.0 + t / 60, 7 * 60)
    assert coord.tracker.rise_reached
    assert coord.session.start_temperature == 5.0
    _feed(hass, coord, freezer, lambda t: 4.0, 60)
    assert coord.session.start_temperature == 5.0
    # Start temperature changes are written with the delayed save.
    freezer.tick(61)
    async_fire_time_changed(hass)
    await hass.async_block_till_done()
    key = session_storage_key(entry.entry_id)
    assert hass_storage[key]["data"]["session"]["start_temperature"] == 5.0


async def test_start_temperature_lowered_until_rise(
    hass: HomeAssistant, entry, no_ble, clock, freezer, hass_storage
) -> None:
    """No time window: a lower reading lowers the start until the rise."""
    coord = await _start(hass, entry, freezer, target=60)
    key = session_storage_key(entry.entry_id)
    _feed(hass, coord, freezer, lambda t: 40.0, 15 * 60)
    _feed(hass, coord, freezer, lambda t: 35.0, 60)
    assert coord.session.start_temperature == 35.0
    # Not written per reading: the store still has the old value ...
    assert hass_storage[key]["data"]["session"]["start_temperature"] == 40.0
    # ... until the delayed save.
    freezer.tick(61)
    async_fire_time_changed(hass)
    await hass.async_block_till_done()
    assert hass_storage[key]["data"]["session"]["start_temperature"] == 35.0
    # After the rise (35 + 6) the start is fixed.
    _feed(hass, coord, freezer, lambda t: 41.0, 60)
    assert coord.tracker.rise_reached
    _feed(hass, coord, freezer, lambda t: 30.0, 60)
    assert coord.session.start_temperature == 35.0


async def test_rise_same_live_and_restored(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    """One rise definition: live (readings) and restore (curve) agree."""
    coord = await _start(hass, entry, freezer, target=80)  # start 40 deg C
    start = coord.session.start_temperature
    assert start == 40.0

    def same() -> bool:
        return coord.tracker.rise_reached == (
            rise_index(coord.curve, start) is not None
        )

    # Warmer than the start: the rise counts from the low (42), not from 40.
    _feed(hass, coord, freezer, lambda t: 42.0, 5 * 60)
    _feed(hass, coord, freezer, lambda t: 47.0, 5 * 60)
    assert not coord.tracker.rise_reached and same()
    _feed(hass, coord, freezer, lambda t: 48.5, 5 * 60)
    assert coord.tracker.rise_reached and same()
    assert rise_threshold(40.0, 42.0) == 48.0


def test_lowered_start() -> None:
    s = _session(start_temperature=20.0)
    assert lowered_start(s, 15.0, False) == 15.0
    assert lowered_start(s, 25.0, False) is None
    assert lowered_start(s, 15.0, True) is None
    assert lowered_start(s.with_(start_temperature=None), 15.0, False) is None


async def test_newton_until_oven_cleared(
    hass: HomeAssistant, entry, no_ble, clock, freezer, hass_storage
) -> None:
    coord = await _start(hass, entry, freezer, target=90, oven_temperature=120)
    tau = 3600.0
    _feed(hass, coord, freezer, lambda t: 120 - 80 * math.exp(-t / tau), 40 * 60)
    await hass.async_block_till_done()
    assert hass.states.get(ETA).attributes["method"] == "newton"
    # A fast rise again (lid opened and closed, fire stoked): still Newton.
    base = coord.tracker.readings[-1][1]
    _feed(hass, coord, freezer, lambda t: base + 2 * t / 60, 5 * 60)
    await hass.async_block_till_done()
    assert coord.session_eta[2] == "newton"
    freezer.tick(61)
    async_fire_time_changed(hass)
    await hass.async_block_till_done()
    assert "newton" not in hass_storage[session_storage_key(entry.entry_id)]["data"]
    # Oven temperature cleared: back to the straight line.
    await hass.services.async_call(
        "number", "set_value", {"entity_id": OVEN, "value": 0}, blocking=True
    )
    await hass.async_block_till_done()
    assert hass.states.get(ETA).attributes["method"] == "line"


async def test_oven_number_validation(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    coord = await _start(hass, entry, freezer, target=60)
    for value in (1, 29):
        with pytest.raises(ServiceValidationError) as err:
            await hass.services.async_call(
                "number",
                "set_value",
                {"entity_id": OVEN, "value": value},
                blocking=True,
            )
        assert err.value.translation_key == "oven_out_of_range"
        assert err.value.translation_placeholders == {
            "min": "30 °C",
            "max": "300 °C",
            "clear": "0 °C",
        }
    assert coord.session.oven_temperature is None
    for value, expected in ((30, 30.0), (300, 300.0), (0, None)):
        await hass.services.async_call(
            "number", "set_value", {"entity_id": OVEN, "value": value}, blocking=True
        )
        assert coord.session.oven_temperature == expected


async def test_stored_newton_and_reached_at_restored(
    hass: HomeAssistant, entry: MockConfigEntry, no_ble, hass_storage
) -> None:
    session = _brisket(oven_temperature=110.0, reached_at=T0 + timedelta(hours=3))
    data = session.as_dict()
    hass_storage[session_storage_key(entry.entry_id)] = {
        "version": 1,
        "minor_version": 1,
        "key": session_storage_key(entry.entry_id),
        "data": {
            "session": data,
            "curve": [],
            "newton": True,
            "last_reading": [T0.timestamp() + 3 * 3600, 91.5],
        },
    }
    coord = await _setup(hass, entry)
    assert coord.session == session
    assert coord.tracker.last_reading == (T0.timestamp() + 3 * 3600, 91.5)
    # From the session: done also while disconnected.
    assert _state(hass, ETA) == "done"
    assert (
        hass.states.get(ETA).attributes["reached_at"] == session.reached_at.isoformat()
    )
    # An unusable reached_at is ignored, not the whole session.
    data["reached_at"] = "garbage"
    assert CookSession.from_dict(data) == session.with_(reached_at=None)


def test_store_without_newton_key_and_old_store_compatible() -> None:
    """Both directions of the store format (the ``newton`` key is gone).

    A store of 0.5.1b2 (``newton`` true) loads and the key is ignored. The
    store of this version has no ``newton`` key. 0.5.1b2 reads that key with
    ``stored.get("newton", False)`` (session.py of 8838e9a, restore), so a
    missing key loads there as ``False``. Every other key that 0.5.1b2
    reads with ``stored[...]`` is still written, inside its try/except.
    """
    session = _brisket(oven_temperature=110.0, start_temperature=20.0)
    curve = [[i * 60, 20.0 + 0.5 * i] for i in range(30)]
    old_store = {"curve": curve, "newton": True, "stall_count": 2}
    tracker = CookTracker()
    tracker.restore(session, old_store)
    assert tracker.curve == [(o, v) for o, v in curve]
    assert "newton" not in tracker.as_store()
    assert not hasattr(tracker, "newton_latched")
    new_store = tracker.as_store()
    # What 0.5.1b2 does with the store of this version:
    assert bool(new_store.get("newton", False)) is False
    for key in ("rise_at", "rate_from", "stall_exit"):
        assert key in new_store  # read as stored[key] there
    again = CookTracker()
    again.restore(session, new_store)
    assert again.curve == tracker.curve
    assert again.as_store() == new_store


# ------------------------------------------------------------ round 3


def test_stall_exit_absolute_rate() -> None:
    """A1: the stall ends at 0.1 deg C/min, not only at half the peak."""
    # Peak 0.5/min; after the plateau the rise comes back at 0.15/min (well
    # below half the peak, which kept the old stall forever).
    curve = _curve((0.5, 70), (0.02, 40), (0.15, 30))
    flags = _run_stall(_brisket(), curve)
    assert any(flags[:110])
    last = len(flags) - 1 - flags[::-1].index(True)
    assert 110 < last < 120
    assert not any(flags[120:])


def test_stall_exit_newton() -> None:
    """With an oven temperature, 0.7 x the Newton rate ends the stall (F)."""
    # Oven 75 deg C, peak 0.5 deg C/min at ~38 deg C: at ~66 deg C Newton
    # expects ~0.125 deg C/min; entering needs below half of it (~0.063),
    # leaving 0.7 x (~0.088). A rise at 0.09/min (below the absolute 0.1)
    # ends the stall with the oven temperature, not without it.
    curve = _curve((0.5, 70), (0.02, 40), (0.09, 20))
    without = _run_stall(_brisket(), curve)
    with_oven = _run_stall(_brisket(oven_temperature=75.0), curve)
    assert without[-1]
    assert any(with_oven[:110])
    assert not with_oven[-1]
    # Hysteresis: 0.07/min is above the entry limit but below the exit
    # limit; a running stall holds.
    between = _curve((0.5, 70), (0.02, 40), (0.07, 20))
    assert _run_stall(_brisket(oven_temperature=75.0), between)[-1]


def test_no_stall_on_cooling_meat() -> None:
    """A2: a cooling probe is no stall, however slowly it falls."""
    session = _brisket()
    # Slow fall at 0.03 deg C/min (the old -0.05 limit held this as a stall
    # for good). The turn passes through a flat window and can enter (it
    # looks like the start of a plateau), but the stall ends once the probe
    # is more than 1.5 deg C below the cook's maximum.
    cooling = _curve((0.5, 70), (-0.03, 60))
    flags = _run_stall(session, cooling)
    below = next(i for i in range(70, len(cooling)) if cooling[i][1] < 65.0 - 1.5)
    assert not any(flags[below:])
    # Once the 10-minute window lies in the fall, it never enters.
    late = _curve((0.5, 70), (-0.03, 60))
    assert all(
        not stall_condition(session, late[: i + 1], peak_rate(late[: i + 1], 20.0))
        for i in range(81, len(late))
    )
    # Flat, but 1.5 deg C below the cook's maximum.
    dropped = _curve((0.5, 70), (-0.3, 5), (0.0, 30))
    assert not any(_run_stall(session, dropped)[72:])
    # Flat within 1 deg C of the maximum: a stall.
    near = _curve((0.5, 70), (-0.3, 2), (0.0, 30))
    assert any(_run_stall(session, near))


def test_peak_skips_probe_pull_and_rebound() -> None:
    """A3: a pulled and re-seated probe's rebound is not the peak."""
    # 0.3 deg C/min, probe pulled (-10 deg C), rebound at 3 deg C/min.
    curve = _curve((0.3, 60), (-10.0, 1), (3.0, 3), (0.3, 30), start=40.0)
    peak = peak_rate(curve, 30.0)
    assert peak.rate * 60 == pytest.approx(0.3, abs=0.02)
    # Without the drop the same rebound would have been the peak.
    raw = max(curve_rate(curve[: i + 1]) or 0 for i in range(len(curve)))
    assert raw * 60 > 0.5


def test_eta_slow_rise_and_cap() -> None:
    """C: no minimum rate; a rate of 0 or less or more than 24 h: none."""
    line = _session(target=90.0, start_temperature=30.0)
    # 0.03 deg C/min, 19.9 deg C left: about 11 h.
    state, finish, method = eta_state(line, _ramp(0.03, 300, start=70.0))
    assert (state, method) == ("estimate", "line")
    assert 10 * 3600 < (finish - T0).total_seconds() < 12 * 3600
    assert eta_state(line, _ramp(0.0, 300, start=70.0))[0] == "estimating"
    assert eta_state(line, _ramp(0.01, 300, start=70.0))[0] == "estimating"
    oven = line.with_(oven_temperature=120.0)
    state, finish, method = eta_state(oven, _ramp(0.03, 300, start=70.0))
    assert (state, method) == ("estimate", "newton")
    # Newton result more than 24 h away (D): no estimate.
    assert eta_state(oven, _ramp(0.005, 300, start=70.0))[0] == ("estimating")
    # Falling: no Newton estimate either (newton_remaining).
    falling = _ramp(-0.1, 300, start=75.0)
    assert eta_state(oven, falling)[0] == "estimating"


def test_eta_stale_flag() -> None:
    """A7: stale data gives estimating; done and stall stay."""
    readings = _ramp(0.5, 600)
    session = _session(target=90.0, start_temperature=20.0)
    assert eta_state(session, readings)[0] == "estimate"
    assert eta_state(session, readings, stale=True) == ("estimating", None, None)
    assert eta_state(session, readings, stale=True, stalled=True)[0] == "stall"
    done = session.with_(reached_at=T0)
    assert eta_state(done, readings, stale=True)[0] == "done"


def test_history_dedupe() -> None:
    record = {"started": T0.isoformat(), "n": 1}
    history = append_history([], record)
    assert append_history(history, {"started": T0.isoformat(), "n": 2}) is history
    assert len(append_history(history, {"started": "other"})) == 2


async def test_start_cook_not_started_by_init_ack(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    """1: the init's target query ack must not start the new session."""
    coord = await _start(hass, entry, freezer, target=60, food_index=STEAK)
    _feed(hass, coord, freezer, lambda t: 40 + t / 60, 6 * 60 + 30)
    old = coord.session
    freezer.tick(60)
    device = coord._client.device
    coord._initialized = False  # e.g. reconnected, init still to do
    device.refuse = {0x01}  # the cook command itself fails
    with pytest.raises(HomeAssistantError):
        await hass.services.async_call(
            DOMAIN,
            "start_cook",
            {"device_id": _device_id(hass, entry), "target": 70},
            blocking=True,
        )
    await hass.async_block_till_done()
    assert coord._initialized  # the init ran and its 0x02 ack came in
    assert coord.session == old
    assert coord.cook_history == []
    # Works again: the cook's own ack starts the new session.
    device.refuse = set()
    coord._initialized = False
    await hass.services.async_call(
        DOMAIN,
        "start_cook",
        {"device_id": _device_id(hass, entry), "target": 70},
        blocking=True,
    )
    await hass.async_block_till_done()
    assert coord.session.started != old.started
    assert coord.session.target == 70.0
    assert len(coord.cook_history) == 1


async def test_start_cook_late_ack_updates_session(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    """I: a late ack of a failed start_cook updates the running session's
    values (no new cook, no restart)."""
    coord = await _start(hass, entry, freezer, target=60, oven_temperature=120)
    old = coord.session
    device = coord._client.device
    device.answer = False
    call = hass.async_create_task(
        hass.services.async_call(
            DOMAIN,
            "start_cook",
            {"device_id": _device_id(hass, entry), "target": 80},
            blocking=True,
        )
    )
    await asyncio.sleep(0)
    await asyncio.sleep(0)
    # No answer: the request times out (frozen clock, so fire the timer).
    freezer.tick(RESPONSE_TIMEOUT + 1)
    async_fire_time_changed(hass)
    with pytest.raises(HomeAssistantError):
        await call
    cook = device.written[-1]
    device.notify(b"\x09\x02" + cook[2 : cook[0] + 1])
    await hass.async_block_till_done()
    assert coord.data.target == 80.0  # the device has it ...
    # ... and the running cook takes it, keeping its start and oven.
    assert coord.session == old.with_(target=80.0)
    assert coord._failed_write is None


def _ack(base: bytes, *, high_c: float | None = None, food: int | None = None) -> bytes:
    payload = bytearray(base)
    if high_c is not None:
        payload[2:4] = round((high_c * 9 / 5 + 32) * 100).to_bytes(2, "little")
    if food is not None:
        payload[7] = food
    return b"\x09\x02" + bytes(payload)


async def test_restart_from_app_starts_new_session(
    hass: HomeAssistant, entry, no_ble, clock, freezer, hass_storage
) -> None:
    """8: a new goal far above a done cook is a new cook (Inkbird app)."""
    coord = await _start(hass, entry, freezer, target=50, food_index=STEAK)
    _feed(hass, coord, freezer, lambda t: 40 + t / 60, 10 * 60)
    _feed(hass, coord, freezer, lambda t: 50 - t / 60, 10 * 60)  # resting
    old = coord.session
    assert old.reached_at is not None
    device = coord._client.device
    # Food changed only: the session follows, stays done.
    device.notify(_ack(device.target, food=BRISKET + 1))
    assert coord.session.started == old.started
    assert coord.session.food_index == BRISKET
    assert coord.session.reached_at == old.reached_at
    # New goal 70, temperature 40: at least 10 below -> new session.
    freezer.tick(60)
    device.notify(_ack(device.target, high_c=70.0))
    await hass.async_block_till_done()
    assert coord.session.started != old.started
    assert coord.session.reached_at is None
    assert coord.session.start_temperature == pytest.approx(40.0, abs=0.1)
    assert coord.session.target == 70.0
    assert len(coord.cook_history) == 1
    assert coord.cook_history[0]["started"] == old.started.isoformat()


async def test_eta_stale_and_station(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    """7/A: no new reading: the last estimate is held for 30 minutes, then
    estimating; probe in the station: estimating at once."""
    coord = await _start(hass, entry, freezer, target=60)
    _feed(hass, coord, freezer, lambda t: 40 + t / 60, 10 * 60)
    assert _state(hass, ETA) == "estimate"
    finish = _state(hass, FINISH)
    assert finish != STATE_UNKNOWN
    freezer.tick(ETA_STALE_AFTER + 2)
    async_fire_time_changed(hass)
    await hass.async_block_till_done()
    assert coord.eta_stale
    assert _state(hass, ETA) == "estimate"  # held
    assert _state(hass, FINISH) == finish
    freezer.tick(ETA_HOLD - ETA_STALE_AFTER)
    async_fire_time_changed(hass)
    await hass.async_block_till_done()
    assert _state(hass, ETA) == "estimating"
    assert _state(hass, FINISH) == STATE_UNKNOWN
    # Fresh readings, then the probe goes into the station.
    _feed(hass, coord, freezer, lambda t: 50 + t / 60, 5 * 60)
    assert _state(hass, ETA) == "estimate"
    coord.handle_notification(
        CHAR_STATUS, _status(BIT_PROBE_CONNECTED, BIT_PROBE_CHARGING)
    )
    await hass.async_block_till_done()
    assert _state(hass, ETA) == "estimating"
    assert _state(hass, FINISH) == STATE_UNKNOWN
    # Done stays done when the readings stop.
    coord.handle_notification(CHAR_STATUS, _status(BIT_PROBE_CONNECTED))
    _feed(hass, coord, freezer, lambda t: 61.0, 60)
    assert _state(hass, ETA) == "done"
    freezer.tick(ETA_STALE_AFTER + 2)
    async_fire_time_changed(hass)
    await hass.async_block_till_done()
    assert _state(hass, ETA) == "done"


async def test_oven_number_in_fahrenheit(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    """9: deg F users clear with the minimum (32 deg F), get deg F limits."""
    hass.config.units = US_CUSTOMARY_SYSTEM
    coord = await _start(hass, entry, freezer, target=60, oven_temperature=120)
    state = hass.states.get(OVEN)
    assert state.attributes["unit_of_measurement"] == "°F"
    assert state.attributes["min"] == 32
    assert float(state.state) == pytest.approx(248)
    with pytest.raises(ServiceValidationError) as err:
        await hass.services.async_call(
            "number", "set_value", {"entity_id": OVEN, "value": 50}, blocking=True
        )
    assert err.value.translation_placeholders == {
        "min": "86 °F",
        "max": "572 °F",
        "clear": "32 °F",
    }
    assert coord.session.oven_temperature == 120.0
    await hass.services.async_call(
        "number", "set_value", {"entity_id": OVEN, "value": 32}, blocking=True
    )
    assert coord.session.oven_temperature is None
    await hass.services.async_call(
        "number", "set_value", {"entity_id": OVEN, "value": 250}, blocking=True
    )
    assert coord.session.oven_temperature == pytest.approx(121.1, abs=0.1)


async def test_shutdown_flushes_minute(
    hass: HomeAssistant, entry, no_ble, clock, freezer, hass_storage
) -> None:
    """13: the minute in progress is in the stored curve after an unload."""
    coord = await _start(hass, entry, freezer, target=60)
    _feed(hass, coord, freezer, lambda t: 40 + t / 60, 2 * 60 + 30)
    assert len(coord.curve) == 2
    assert await hass.config_entries.async_unload(entry.entry_id)
    await hass.async_block_till_done()
    stored = hass_storage[session_storage_key(entry.entry_id)]["data"]["curve"]
    assert [o for o, _ in stored] == [0, 60, 120]
    # Restarted within the same minute: no second point for it.
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    coord = entry.runtime_data
    _attach_authenticated(coord)
    _feed(hass, coord, freezer, lambda t: 43.0, 2 * 60, step=10)
    offsets = [o for o, _ in coord.curve]
    assert offsets == sorted(set(offsets))


def test_translations_reached_at() -> None:
    """14: the reached_at attribute of cook_eta has a name."""
    base = Path(__file__).parents[1] / "custom_components/inkbird_thermometer"
    for name in ("strings.json", "translations/en.json", "translations/de.json"):
        data = json.loads((base / name).read_text())
        attrs = data["entity"]["sensor"]["cook_eta"]["state_attributes"]
        assert attrs["reached_at"]["name"]
