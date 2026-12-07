"""0.5.0b4: the curve model (method ``curve``) without an oven temperature.

Newton's law with the asymptote fitted from the per-minute curve, used only
when its guards hold (session.CURVE_FIT_*). Backtest on the real water test
of 2026-11-22 (fixtures/water_2026-11-22.csv: unix s, deg C from the
recorder), synthetic slow cooks, an S-curve, a stall, noise and a restart.
"""

from __future__ import annotations

from collections.abc import Callable
import csv
from datetime import timedelta
import itertools
import math
from pathlib import Path
import random
from typing import Any
from unittest.mock import patch

import pytest

pytest.importorskip("pytest_homeassistant_custom_component")

from test_eta import ETA, _feed, _start
from test_eta_hold import _with_stall
from test_integration import MILLIS
from test_session import T0, _session

from custom_components.inkbird_thermometer import coordinator as coord_mod
from custom_components.inkbird_thermometer.sensor import InkbirdSessionSensor
from custom_components.inkbird_thermometer.session import (
    CURVE_FIT_GAP,
    CURVE_FIT_MIN_MINUTES,
    CURVE_FIT_STABLE,
    METHOD_CURVE,
    METHOD_LINE,
    CookTracker,
    HeldEta,
    curve_model,
    drops,
    eta_state,
    fit_asymptote,
    with_hold,
)
from homeassistant.core import HomeAssistant
from homeassistant.util import dt as dt_util


@pytest.fixture
def clock():
    """The clock of the auth test vector (as in test_eta)."""
    with patch.object(coord_mod.time, "time_ns", return_value=MILLIS * 1_000_000):
        yield


WATER = Path(__file__).parent / "fixtures" / "water_2026-11-22.csv"
# Cook start 18:17:34 CET (17:17:34 UTC), probe 20.79 deg C; 55 deg C was
# reached at 18:38:18.113 CET (the recorder's first reading at or above it).
WATER_START = 1795367854.0
WATER_GOAL = 55.0


def _water() -> list[tuple[float, float]]:
    with WATER.open() as handle:
        return [(float(t), float(v)) for t, v in csv.reader(handle)]


def _line_state(tracker: CookTracker, session: Any, now: float) -> Any:
    """What the straight line alone says (no curve model)."""
    return eta_state(
        session,
        tracker.readings,
        stalled=tracker.stalled,
        risen=tracker.rate_from is not None,
        since=tracker.rate_from,
        pending=tracker.stall.pending,
        stale=tracker.reading_age(now) > 300,
    )


# ------------------------------------------------------------ fit


def test_fit_recovers_newton() -> None:
    points = [(i * 60.0, 120 - 115 * math.exp(-i / 180)) for i in range(60)]
    fit = fit_asymptote(points)
    assert fit is not None
    assert fit[0] == pytest.approx(120, abs=0.5)
    assert fit[1] / 3600 == pytest.approx(3.0, rel=0.02)


def test_fit_straight_line_has_no_asymptote() -> None:
    """No curvature: the best asymptote runs to the cap - no fit."""
    assert fit_asymptote([(i * 60.0, 20 + 0.5 * i) for i in range(30)]) is None
    # Accelerating (the lag of an S-curve): no fit either.
    assert fit_asymptote([(i * 60.0, 20 + 0.01 * i * i) for i in range(30)]) is None


def test_oven_temperature_takes_precedence() -> None:
    session = _session(target=100.0, oven_temperature=110.0)
    curve = [(i * 60, 110 - 90 * math.exp(-i / 40)) for i in range(30)]
    assert curve_model(session, curve, 0) is None
    assert curve_model(session.with_(oven_temperature=None), curve, 0) is not None


# ------------------------------------------------------------ backtest


def test_water_backtest() -> None:
    """Real data: the method switches to curve only once the fits agree,
    from then on every estimate for 55 deg C is within 1 minute of the real
    18:38:18; the straight line before it is late."""
    tracker = CookTracker()
    session = _session(
        started=dt_util.utc_from_timestamp(WATER_START),
        target=WATER_GOAL,
        start_temperature=20.79,
    )
    readings = [p for p in _water() if p[0] >= WATER_START]
    actual = next(t for t, v in readings if v >= WATER_GOAL)
    assert dt_util.utc_from_timestamp(actual).strftime("%H:%M:%S") == "17:38:18"
    switched: float | None = None
    for t, v in readings:
        result = tracker.add_reading(session, dt_util.utc_from_timestamp(t), v)
        if result.changes:
            session = session.with_(**result.changes)
        eta = tracker.eta(session, t)
        if eta is None or eta[0] != "estimate":
            continue
        if eta[2] == METHOD_CURVE:
            if switched is None:
                switched = t
                # Enough points since the settling, in each stable fit.
                first = tracker._first(session)
                assert first is not None
                assert (
                    len(tracker.curve) - first
                    >= CURVE_FIT_MIN_MINUTES + (CURVE_FIT_STABLE - 1) * CURVE_FIT_GAP
                )
            assert abs(eta[1].timestamp() - actual) <= 60, (t, eta)
            assert tracker.model is not None
            assert 90 <= tracker.model[0] <= 115
        else:
            assert switched is None, "no switch back to line"
            assert eta[2] == METHOD_LINE
    assert switched is not None
    # 18:34:35 - 17 minutes after the start, 4 before the goal (0.5.0b4
    # review: stability over fits 3 minutes apart and two passing minutes
    # in a row; it was 18:31:39).
    assert 16 * 60 <= switched - WATER_START <= 18 * 60


# ------------------------------------------------------------ simulations


def _newton(oven: float, start: float, tau: float) -> Callable[[float], float]:
    return lambda t: oven - (oven - start) * math.exp(-t / tau)


def _scurve(oven: float, start: float, tau: float) -> Callable[[float], float]:
    """Lag, then approach (second order): S-shaped, inflection at tau."""
    return lambda t: oven - (oven - start) * (1 + t / tau) * math.exp(-t / tau)


def _cook(
    f: Callable[[float], float],
    goal: float,
    hours: float,
    *,
    noise: float = 0.05,
    food: int | None = None,
    step: float = 10,
) -> tuple[list[tuple[float, Any, Any, bool]], float]:
    """(t, eta, line-only eta, stalled or pending) every ``step`` s, and
    the true time the goal is reached."""
    rnd = random.Random(1)
    tracker = CookTracker()
    extra = {} if food is None else {"food_index": food}
    session = _session(target=goal, start_temperature=None, **extra)
    rows = []
    finish = None
    t = 0.0
    while t <= hours * 3600:
        value = f(t)
        if finish is None and value >= goal:
            finish = t
        now = T0 + timedelta(seconds=t)
        result = tracker.add_reading(session, now, value + rnd.gauss(0, noise))
        if result.changes:
            session = session.with_(**result.changes)
        stamp = now.timestamp()
        rows.append(
            (
                t,
                tracker.eta(session, stamp),
                # The line and the model's own state at this moment (the
                # finish shown is kept for the rest of the minute).
                (
                    _line_state(tracker, session, stamp),
                    tracker._state(session, stamp, station=False),
                ),
                # Stalled, or pending without a held estimate standing in.
                tracker.stalled
                or (
                    tracker.stall.pending
                    and (tracker.held is None or tracker.held.method != METHOD_CURVE)
                ),
            )
        )
        t += step
    assert finish is not None
    return rows, finish


def _error_at(rows: list, finish: float, fraction: float) -> tuple[str, float]:
    _, eta, _, _ = min(rows, key=lambda r: abs(r[0] - fraction * finish))
    assert eta[0] == "estimate"
    return eta[2], (eta[1].timestamp() - T0.timestamp() - finish) / 60


def _never_shorter(rows: list) -> None:
    """The model's time is not shorter than the line's at the same moment
    (where the line has a time) - but where the line's is more than
    CURVE_LINE_FLOOR_MAX times the model's (a collapsing rate, the floor
    stops there; 0.5.0b5 review): then at least that much, and rare."""
    shorter = 0
    for t, _, (line, model), _ in rows:
        if (
            model
            and model[0] == "estimate"
            and model[2] == METHOD_CURVE
            and line[0] == "estimate"
            and model[1] < line[1]
        ):
            now = T0.timestamp() + t
            shown = model[1].timestamp() - now
            assert line[1].timestamp() - now >= shown, t
            shorter += 1
    assert shorter <= 0.03 * len(rows)


@pytest.mark.parametrize(
    ("oven", "tau", "goal", "hours", "bound"),
    [
        (120.0, 3 * 3600, 93.0, 7, 3),  # pork shoulder, low and slow
        (56.0, 25 * 60, 54.0, 2, 2),  # sous-vide
    ],
)
@pytest.mark.parametrize("noise", [0.05, 0.2])
def test_slow_newton_cooks(oven, tau, goal, hours, bound, noise) -> None:
    """Exactly Newton (favours the model): curve from early on, never
    shorter than the line; at half the cook within ``bound`` minutes (with
    0.2 deg C noise twice that), the line 20-45 minutes early."""
    rows, finish = _cook(_newton(oven, 5.0, tau), goal, hours, noise=noise)
    _never_shorter(rows)
    method, error = _error_at(rows, finish, 0.5)
    assert method == METHOD_CURVE
    assert abs(error) <= bound * (2 if noise > 0.1 else 1)
    line = next(r for r in rows if r[0] >= 0.5 * finish)[2][0]
    assert (line[1].timestamp() - T0.timestamp() - finish) / 60 < -20


def test_s_curve_no_curve_during_the_lag() -> None:
    """Meat is S-shaped: during the lag (accelerating, before the
    inflection at tau) no curve; never shorter than the line."""
    tau = 3600.0
    rows, _ = _cook(_scurve(120.0, 5.0, tau), 93.0, 7)
    _never_shorter(rows)
    for t, eta, _, _ in rows:
        if t <= tau:
            assert eta[2] != METHOD_CURVE, t


def test_stall_no_curve() -> None:
    """Brisket with a 3 h stall at 65 deg C: no curve while the stall is
    confirmed or pending (except a curve estimate held from before);
    never shorter than the line. After the stall the model fits only the
    curve after its end and is accurate again (review 2026-11-22: the
    plateau in the fit made it 257 min late)."""
    rows, finish = _cook(
        _with_stall(_newton(110.0, 4.0, 400 * 60), 65, 3 * 3600),
        93.0,
        16,
        food=9,
        step=30,
    )
    _never_shorter(rows)
    assert any(eta[0] == "stall" for _, eta, _, _ in rows)
    for _, eta, _, stalled in rows:
        if stalled:
            assert eta[2] != METHOD_CURVE
    # After the stall (12.5-14.5 h, finish 15 h): curve again; 90 % of
    # the estimates within 10 minutes. Single outliers come from the
    # floor: where the noisy line's time is later, it is shown (rule d).
    # The line alone: up to 36 minutes early at the half hours.
    after = [r for r in rows if 12.5 * 3600 <= r[0] <= 14.5 * 3600]
    assert all(eta[2] == METHOD_CURVE for _, eta, _, _ in after)
    errors = [
        abs(eta[1].timestamp() - T0.timestamp() - finish) for _, eta, _, _ in after
    ]
    assert sum(e <= 600 for e in errors) >= 0.9 * len(errors)


def test_restart_refits_from_the_stored_curve() -> None:
    """No stored model: a restart refits from the stored curve (rounded to
    0.1 deg C) and keeps using it."""
    f = _newton(120.0, 5.0, 3 * 3600)
    tracker = CookTracker()
    session = _session(target=93.0, start_temperature=None)
    t = 0.0
    while t <= 2 * 3600:
        result = tracker.add_reading(session, T0 + timedelta(seconds=t), f(t))
        if result.changes:
            session = session.with_(**result.changes)
        t += 10
    assert tracker.model is not None
    tracker.flush_minute()
    stored = tracker.as_store()
    assert "model" not in stored and stored["means"] == []
    restored = CookTracker()
    restored.restore(session, stored)
    assert restored.model is not None
    assert restored.model[0] == pytest.approx(tracker.model[0], abs=1.0)
    while t <= 2 * 3600 + 600:
        now = T0 + timedelta(seconds=t)
        restored.add_reading(session, now, f(t))
        t += 10
    eta = restored.eta(session, (T0 + timedelta(seconds=t - 10)).timestamp())
    assert eta is not None and eta[2] == METHOD_CURVE


# ------------------------------------------------------------ entity


async def test_cook_eta_curve_attributes(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    """Method curve with the fitted asymptote (not recorded) and a forecast
    in the model's shape (slowing down)."""
    assert "asymptote" in InkbirdSessionSensor._unrecorded_attributes
    coord = await _start(hass, entry, freezer, target=80, food_index=26)
    f = _newton(110.0, 40.0, 40 * 60)
    _feed(hass, coord, freezer, f, 25 * 60, step=10)
    await hass.async_block_till_done()
    state = hass.states.get(ETA)
    assert state.state == "estimate"
    assert state.attributes["method"] == "curve"
    assert state.attributes["asymptote"] == pytest.approx(110, abs=3)
    forecast = state.attributes["forecast"]
    steps = [b[1] - a[1] for a, b in itertools.pairwise(forecast)]
    assert steps[0] > steps[-2] > 0


def test_reseat_out_of_the_food_for_15_minutes() -> None:
    """Review: a probe out of the food (25 deg C) for up to 15 minutes, then
    re-seated: the drop until the curve is back at its level is left out,
    the curve model stays accurate."""
    core = _newton(120.0, 5.0, 3 * 3600)
    finish = next(t for t in range(0, 9 * 3600, 10) if core(t) >= 93)
    for out in (120, 300, 900):

        def probe(t: float, out: float = out) -> float:
            if 7200 <= t < 7200 + out:
                return 25.0
            if t >= 7200 + out:
                return core(t) - (core(t) - 25) * math.exp(-(t - 7200 - out) / 50)
            return core(t)

        rows, _ = _cook(probe, 93.0, 5)
        for t, eta, _, _ in rows:
            if 7200 + out + 600 <= t <= 4.2 * 3600:
                assert eta[2] == METHOD_CURVE, (out, t)
                assert abs(eta[1].timestamp() - T0.timestamp() - finish) <= 5 * 60


def test_no_flips_and_swings_in_a_slow_cook() -> None:
    """Review: after the first switch to curve no flip back to line in a
    normal slow cook (noise 0.1 / 0.2 deg C), and no minute-to-minute swing
    of the remaining time over 20 % while more than an hour is left."""
    for noise in (0.1, 0.2):
        rows, _ = _cook(_newton(120.0, 5.0, 3 * 3600), 93.0, 5, noise=noise)
        methods = [eta[2] for _, eta, _, _ in rows if eta and eta[0] == "estimate"]
        first = methods.index(METHOD_CURVE)
        assert set(methods[first:]) == {METHOD_CURVE}, noise
        minutes = [r for r in rows if r[0] % 60 == 0 and r[1][2] == METHOD_CURVE]
        for (t0, a, _, _), (t1, b, _, _) in itertools.pairwise(minutes):
            left = a[1].timestamp() - T0.timestamp() - t0
            if left > 3600:
                assert abs(b[1].timestamp() - a[1].timestamp()) <= 0.2 * left, t1


# ------------------------------------------------------------ 0.5.0b5

# Live test 2026-11-22, water on a low stove setting: start 20:11:02 CET
# (19:11:02 UTC) at 17.28 deg C, target 70, no oven; the recording ends
# 21:10 CET at 64.1 deg C. A drifted from 79 to 71 deg C.
LOW_STOVE = Path(__file__).parent / "fixtures" / "water_2026-11-22_low_stove.csv"
LOW_STOVE_START = 1795374662.0


def _replay(
    path: Path,
    start: float,
    target: float,
    temperature: float,
    raws: list | None = None,
) -> list:
    """(t, eta, model) after every reading of a recorded cook; ``raws``
    collects the raw finish (before the median) of each row."""
    with path.open() as handle:
        readings = [(float(t), float(v)) for t, v in csv.reader(handle)]
    tracker = CookTracker()
    session = _session(
        started=dt_util.utc_from_timestamp(start),
        target=target,
        start_temperature=temperature,
    )
    rows = []
    for t, v in readings:
        if t < start:
            continue
        result = tracker.add_reading(session, dt_util.utc_from_timestamp(t), v)
        if result.changes:
            session = session.with_(**result.changes)
        rows.append((t, tracker.eta(session, t), tracker.model))
        if raws is not None:
            raws.append(tracker.raw_finish)
    return rows


def test_low_stove_goal_near_the_asymptote() -> None:
    """Live 0.5.0b4: line -> curve -> line -> curve -> line and a finish
    wandering 20:52 ... 21:51. Now: one method change (line -> curve), the
    curve times only move later as A sinks, and once A is too near the
    goal for a time (about 70.9 deg C at 62 deg C) the state is
    unreachable to the end, with the asymptote."""
    rows = _replay(LOW_STOVE, LOW_STOVE_START, 70.0, 17.28)
    methods = [eta[2] for _, eta, _ in rows if eta and eta[0] == "estimate"]
    changes = sum(1 for a, b in itertools.pairwise(methods) if a != b)
    assert changes == 1 and methods[-1] == METHOD_CURVE
    states = [eta[0] for _, eta, _ in rows]
    first = states.index("unreachable")
    assert set(states[first:]) == {"unreachable"}
    # 20:51 CET: A about 74 with the fits 1.4-4.5 deg C apart (0.5.0b5
    # review: the uncertainty is how much the fits disagree, not a fixed
    # 0.5 deg C; it was 21:04 at A about 70.9).
    switch = dt_util.utc_from_timestamp(rows[first][0])
    assert "19:45" <= switch.strftime("%H:%M") <= "20:05"
    assert rows[-1][2] is not None and rows[-1][2][0] < 71.5
    # Curve times: later and later as A sinks, never back by more than the
    # minute's rounding; the finish changes at most once a minute.
    curve = [
        (t, eta[1])
        for t, eta, _ in rows
        if eta[0] == "estimate" and eta[2] == METHOD_CURVE
    ]
    for (_, a), (_, b) in itertools.pairwise(curve):
        assert b >= a - timedelta(minutes=1)
    per_minute: dict[int, set] = {}
    for t, eta, _ in rows:
        if eta[0] == "estimate":
            per_minute.setdefault(int(t // 60), set()).add(eta[1])
    assert max(len(v) for v in per_minute.values()) <= 2


def test_unreachable_is_left_when_the_heat_goes_up() -> None:
    """Asymptote 69.5 deg C against goal 70: unreachable (levelling off
    below the goal); the heat turned up (asymptote 90) - back to a time
    (with hysteresis, not at once)."""
    low = _newton(69.5, 15.0, 25 * 60)
    turn = 100 * 60

    def f(t: float) -> float:
        if t < turn:
            return low(t)
        start = low(turn)
        return 90 - (90 - start) * math.exp(-(t - turn) / (25 * 60))

    rows, _ = _cook(f, 70.0, 3, noise=0.02)
    states = [(t, eta[0]) for t, eta, _, _ in rows]
    assert any(s == "unreachable" for t, s in states if 70 * 60 <= t < turn)
    after = [s for t, s in states if turn + 20 * 60 <= t <= turn + 30 * 60]
    assert after and set(after) <= {"estimate", "done"}


async def test_cook_eta_unreachable_attributes(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    """State unreachable with method curve, the asymptote and the reason
    (level: A below the goal); no finish time, no forecast."""
    coord = await _start(hass, entry, freezer, target=70, food_index=26)
    f = _newton(69.6, 40.0, 25 * 60)
    _feed(hass, coord, freezer, f, 60 * 60, step=10)
    await hass.async_block_till_done()
    state = hass.states.get(ETA)
    assert state.state == "unreachable"
    assert state.attributes["method"] == "curve"
    assert state.attributes["reason"] == "level"
    assert state.attributes["asymptote"] == pytest.approx(69.6, abs=0.5)
    assert "forecast" not in state.attributes


# Live test 2026-11-22, water, the stove turned down mid-cook: start
# 21:18:35 CET (20:18:35 UTC) at 20.04 deg C, target 70; the probe peaked
# at 55.1 deg C (20:26:50 UTC) and dipped 3.3 deg C in 35 s.
POWER_DOWN = Path(__file__).parent / "fixtures" / "water_2026-11-22_power_down.csv"
POWER_DOWN_START = 1795378715.0


def test_power_down_dip_is_no_pull_and_no_past_finish() -> None:
    """0.5.0b4 live: the dip was taken for a pulled probe (drop of more than
    2.5 deg C), the rate was ignored for 12 minutes and the held finish
    20:30 UTC stayed after it had passed (0 min left at 55.8 of 70 deg C).
    Now the dip is no pull (shallow, no rebound, back near its level in
    47 s; see drops): every reading keeps a
    fresh estimate, no finish is ever at or before now, and within 5
    minutes of the peak (one ETA window, the slope then covers the slower
    part) the raw time moves later; the shown time (median of 10 minutes,
    0.6.0b3) has not followed yet within the 5.3 minutes of the recording
    (the median needs about half its window): it stays near the old time."""
    raws: list = []
    rows = _replay(POWER_DOWN, POWER_DOWN_START, 70.0, 20.04, raws)
    peak = 1795379210.0  # 20:26:50 UTC
    for t, eta, _ in rows:
        if eta[0] == "estimate":
            assert eta[1].timestamp() > t, (t, eta)
    after = [(t, eta) for t, eta, _ in rows if t >= peak]
    assert all(eta[0] == "estimate" for _, eta in after)
    before = next(eta[1] for t, eta, _ in reversed(rows) if t < peak)
    assert all(abs(eta[1] - before) <= timedelta(minutes=5) for _, eta in after)
    raw_after = [raw for (t, _, _), raw in zip(rows, raws) if t >= peak and raw]
    assert max(raw_after) - before >= timedelta(minutes=5)
    assert raw_after[-1] - before >= timedelta(minutes=10)


def test_held_finish_never_in_the_past() -> None:
    """A held estimate whose finish has passed is not shown."""
    finish = dt_util.utc_from_timestamp(T0.timestamp() + 600)
    held = HeldEta(finish, METHOD_LINE, T0.timestamp())
    waiting = ("estimating", None, None)
    now = T0.timestamp() + 300
    assert with_hold(waiting, held, now, risen=True) == (
        "estimate",
        finish,
        METHOD_LINE,
    )
    assert with_hold(waiting, held, now + 300, risen=True) == waiting
    assert with_hold(waiting, held, now + 400, risen=True) == waiting


# ------------------------------------------------------------ 0.5.0b5 review


def _pulled(kind: str) -> Callable[[float], float]:
    """Meat curve A 120 deg C, tau 4 h; at 1.5 h (about 41 deg C) a 4 deg C
    re-seat dip for 20 s, or 10 minutes in 37 / 20 deg C air (review
    sim_dip.py)."""
    core = _newton(120.0, 5.0, 4 * 3600)
    pull = 5400

    def f(t: float) -> float:
        base = core(t)
        if t < pull:
            return base
        if kind == "reseat4":
            if t < pull + 20:
                return base - 4 * (t - pull) / 20
            return base - 4 * math.exp(-(t - pull - 20) / 60)
        air = float(kind[4:])
        high = core(pull)
        if t < pull + 600:
            return air + (high - air) * math.exp(-(t - pull) / 90)
        out = air + (high - air) * math.exp(-600 / 90)
        return base - (base - out) * math.exp(-(t - pull - 600) / 50)

    return f


@pytest.mark.parametrize("kind", ["reseat4", "warm37", "warm20"])
def test_pulled_probe_keeps_the_estimate(kind: str) -> None:
    """S1: a 4 deg C re-seat dip, or 10 minutes out of the food: a pull (it
    rebounds, or stays below the level for long); the rate and the curve
    model leave it out, the estimate stays within 2 minutes (but for the
    first 2 minutes of a pull into the air) and is never unreachable (b4: -1; b5 before the fix: +1148 min, then
    unreachable for 14 minutes)."""
    f = _pulled(kind)
    core = _newton(120.0, 5.0, 4 * 3600)
    finish = next(t for t in range(0, 20 * 3600, 5) if core(t) >= 70)
    rows, _ = _cook(f, 70.0, 4.0, noise=0.05, step=10)
    for t, eta, _, _ in rows:
        if 5400 - 60 <= t <= 5400 + 1800:
            assert eta[0] in ("estimate", "estimating"), (kind, t, eta)
            if eta[0] == "estimate":
                # The first 2 minutes of a pull into the air, before the drop of
                # 2.5 deg C is there: the time from the falling reading.
                bound = 15 * 60 if 5400 < t < 5400 + 120 else 120
                error = abs(eta[1].timestamp() - T0.timestamp() - finish)
                assert error <= bound, (kind, t, error)


@pytest.mark.parametrize("minutes", [32, 40, 48, 54])
def test_low_stove_restart_without_flips(minutes: int) -> None:
    """S2: a restart during the low-stove replay keeps the curve model and
    the unreachable flag (stored): no flip to the line or back."""
    with LOW_STOVE.open() as handle:
        readings = [(float(t), float(v)) for t, v in csv.reader(handle)]
    tracker = CookTracker()
    session = _session(
        started=dt_util.utc_from_timestamp(LOW_STOVE_START),
        target=70.0,
        start_temperature=17.28,
    )
    restart = LOW_STOVE_START + minutes * 60
    states = []
    done = False
    for t, v in readings:
        if t < LOW_STOVE_START:
            continue
        if not done and t >= restart:
            tracker.flush_minute()
            stored = tracker.as_store()
            tracker = CookTracker()
            tracker.restore(session, stored)
            done = True
        result = tracker.add_reading(session, dt_util.utc_from_timestamp(t), v)
        if result.changes:
            session = session.with_(**result.changes)
        eta = tracker.eta(session, t)
        if t >= restart - 60:
            states.append((eta[0], eta[2]))
    kinds = [s for s in states if s[0] in ("estimate", "unreachable")]
    assert ("estimate", METHOD_LINE) not in kinds
    # At most the one change curve -> unreachable, never back.
    changes = [b for a, b in itertools.pairwise(kinds) if a != b]
    assert changes in ([], [("unreachable", METHOD_CURVE)])


@pytest.mark.parametrize("bath", [56.5, 57.0, 58.0])
def test_sous_vide_without_oven_is_never_unreachable(bath: float) -> None:
    """S3: a bath 0.5-2 deg C above the goal (56), no oven temperature: the
    goal is reached; the model never calls it out of reach (it showed
    unreachable for 45-80 minutes)."""
    rows, _ = _cook(_newton(bath, 5.0, 25 * 60), 56.0, 2.5, noise=0.05)
    assert all(eta[0] != "unreachable" for _, eta, _, _ in rows)
    assert rows[-1][1][0] == "done"


def test_heat_turned_up_slightly_leaves_unreachable() -> None:
    """S3: asymptote 69 against goal 70 (unreachable, level), then 72: back
    to a time well before the goal comes (it stayed unreachable)."""
    tau = 25 * 60
    low = _newton(69.0, 15.0, tau)
    turn = 2 * tau

    def f(t: float) -> float:
        if t < turn:
            return low(t)
        return 72 - (72 - low(turn)) * math.exp(-(t - turn) / tau)

    rows, finish = _cook(f, 70.0, turn / 3600 + 3, noise=0.05)
    before = [eta[0] for t, eta, _, _ in rows if turn - 10 * 60 <= t < turn]
    assert "unreachable" in before
    later = [eta for t, eta, _, _ in rows if turn + 25 * 60 <= t < finish]
    assert later and all(eta[0] == "estimate" for eta in later)


def test_drops_classify_pulls_and_dips() -> None:
    """drops: a re-seat dip that rebounds and a probe out of the food for
    minutes are pulls; the stove-down dip of the power-down replay (3.3
    deg C, back near its level in 47 s, no rebound) is none; a drop still
    below its level is open."""
    t0 = T0.timestamp()

    def series(f: Callable[[float], float], seconds: int) -> list:
        return [(t0 + t, f(t)) for t in range(0, seconds, 5)]

    reseat = series(
        lambda t: 40 - (4 * t / 20 if t < 20 else 4 * math.exp(-(t - 20) / 60)), 300
    )
    found = drops(reseat)
    assert len(found) == 1 and found[0].pull and found[0].back is not None
    out = series(lambda t: 41 if t < 60 else (37 if t < 660 else 41), 900)
    assert drops(out)[0].pull
    still = series(lambda t: 41 if t < 60 else 37.5, 300)
    assert drops(still) == [drops(still)[0]] and drops(still)[0].back is None
    with POWER_DOWN.open() as handle:
        readings = [(float(t), float(v)) for t, v in csv.reader(handle)]
    assert drops(readings) == []
