"""Round 4: held estimate, re-seat, stall confirmation, own acks, resource.

Curve behaviour is simulated with CookTracker, the code path the
coordinator runs for every reading.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from datetime import timedelta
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
from test_eta import (
    BRISKET,
    ETA,
    STEAK,
    _brisket,
    _curve,
    _feed,
    _ramp,
    _run_stall,
    _start,
)
from test_integration import MILLIS, _setup, _state
from test_session import T0, _session

from custom_components.inkbird_thermometer import coordinator as coord_mod, frontend
from custom_components.inkbird_thermometer.const import (
    CARD_URL,
    DOMAIN,
    RESPONSE_TIMEOUT,
    session_storage_key,
)
from custom_components.inkbird_thermometer.session import (
    ETA_DROP_SETTLE,
    ETA_HOLD,
    ETA_MAX_REMAINING,
    ETA_MIN_RISE,
    ETA_MIN_SPAN,
    NEWTON_INFLECTION_MINUTES,
    STALL_CONFIRM,
    STALL_NEWTON_EXIT_FRACTION,
    CookSession,
    CookTracker,
    HeldEta,
    StallState,
    drop_end,
    eta_state,
    peak_rate,
    reference_max,
    rise_index,
    rise_rate,
    stall_condition,
    update_stall,
    with_hold,
)
from homeassistant.config_entries import SOURCE_IGNORE
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.template import Template
from homeassistant.setup import async_setup_component


@pytest.fixture
def clock():
    """The clock of the auth test vector (as in test_eta)."""
    with patch.object(coord_mod.time, "time_ns", return_value=MILLIS * 1_000_000):
        yield


# ------------------------------------------------------------ simulation


def _newton(oven: float, start: float, tau_min: float) -> Callable[[float], float]:
    """Core temperature heating by Newton's law (t in seconds)."""
    return lambda t: oven - (oven - start) * math.exp(-t / 60 / tau_min)


def _with_stall(
    base: Callable[[float], float], at: float, hold: float, floor: float = 0.05
) -> Callable[[float], float]:
    """``base`` slowed to ``floor`` of its pace from ``at`` deg C for
    ``hold`` seconds (time warp), as a brisket stalls."""
    step, values, tau, t = 5.0, [], 0.0, 0.0
    start: float | None = None
    while t <= 24 * 3600:
        value = base(tau)
        values.append(value)
        if start is None and value >= at:
            start = t
        slow = start is not None and start <= t < start + hold
        tau += step * (floor if slow else 1.0)
        t += step

    def f(t: float) -> float:
        i = min(int(t // step), len(values) - 2)
        frac = (t - i * step) / step
        return values[i] * (1 - frac) + values[i + 1] * frac

    return f


class Run:
    """States of a simulated cook."""

    def __init__(self) -> None:
        self.states: list[tuple[float, str, Any, Any, bool, float | None]] = []
        self.events: list[float] = []
        self.tracker = CookTracker()
        self.session: CookSession | None = None

    def after_rise(self) -> list[str]:
        """States from the rise on (the owner's rule: never estimating)."""
        return [s for _, s, _, _, risen, _ in self.states if risen]

    def at(self, minute: float) -> tuple[str, Any, Any]:
        """State at the first sample at or after ``minute``."""
        for t, state, finish, method, _, _ in self.states:
            if t >= minute * 60:
                return state, finish, method
        raise AssertionError(minute)


def _simulate(
    session: CookSession,
    temperature: Callable[[float], float | None],
    hours: float,
    *,
    step: float = 5,
    noise: float = 0.05,
    seed: int = 1,
    tracker: CookTracker | None = None,
    run: Run | None = None,
    start: float = 0.0,
) -> Run:
    """Feed a reading every ``step`` s (``None``: no reading) into a
    CookTracker the way the coordinator does; record the ETA each step."""
    rnd = random.Random(seed)
    run = run or Run()
    if tracker is not None:
        run.tracker = tracker
    run.session = run.session or session
    t = start
    while t <= hours * 3600:
        now = T0 + timedelta(seconds=t)
        value = temperature(t)
        if value is not None:
            result = run.tracker.add_reading(
                run.session, now, value + rnd.gauss(0, noise)
            )
            if result.changes:
                run.session = run.session.with_(**result.changes)
            if result.stall_event:
                run.events.append(t)
        eta = run.tracker.eta(run.session, now.timestamp())
        assert eta is not None
        # "Risen" = the rate's readings have started: the end of the probe's
        # settling after the rise (rate_from, 0.5.0b2) plus ETA_MIN_SPAN.
        # From there on the owner's rule holds: never estimating again.
        since = run.tracker.rate_from
        risen = since is not None and now.timestamp() >= since + ETA_MIN_SPAN
        run.states.append((t, eta[0], eta[1], eta[2], risen, value))
        t += step
    return run


def _first(f: Callable[[float], float], value: float) -> float:
    t = 0.0
    while f(t) < value:
        t += 5
    return t


# ------------------------------------------------------------ A: hold


@pytest.mark.parametrize(
    ("food", "goal", "oven", "tau", "start"),
    [
        (STEAK, 57.0, 200.0, 60, 5.0),
        (STEAK, 57.0, None, 60, 5.0),
        (BRISKET, 93.0, 110.0, 400, 4.0),
        (BRISKET, 93.0, None, 400, 4.0),
    ],
)
def test_never_estimating_after_the_rise(food, goal, oven, tau, start) -> None:
    """Owner's order: estimating before the 6 deg C rise, afterwards a time
    (or stall / done) all the way, including the slow end phase."""
    core = _newton(oven or 110.0, start, tau)
    session = _session(
        food_index=food, target=goal, oven_temperature=oven, start_temperature=None
    )
    hours = _first(core, goal) / 3600 + 0.5
    run = _simulate(session, core, hours)
    before = [s for _, s, _, _, risen, _ in run.states if not risen]
    assert set(before) == {"estimating"}
    after = run.after_rise()
    assert "estimating" not in after
    assert after[-1] == "done"
    # The rise counts on readings (two in a row 6 deg C above the start).
    # Without a step (a smooth curve) the fast path applies: settled at the
    # rise reading itself, the rate from there, the first estimate
    # ETA_MIN_SPAN later - or when the fast path could decide (it needs
    # SETTLE_CHECKS increases after the largest one), whichever is later.
    rise = rise_index(run.tracker.curve, run.session.start_temperature)
    rise_at = run.tracker.rise_at
    assert rise_at is not None
    assert run.tracker.rate_from == rise_at
    assert core(rise_at - T0.timestamp()) >= start + ETA_MIN_RISE - 0.3
    first = next(t for t, state, *_ in run.states if state == "estimate")
    assert first >= rise_at - T0.timestamp() + ETA_MIN_SPAN
    assert first <= rise_at - T0.timestamp() + ETA_MIN_SPAN + 3 * 60
    assert run.tracker.curve[rise][0] < _first(core, start + ETA_MIN_RISE) + 60


def test_never_estimating_through_a_stall() -> None:
    """Brisket with a 3 h stall: estimate, (held while confirming) stall,
    estimate, done; the event fires once, after 20 confirmed minutes."""
    core = _with_stall(_newton(110.0, 4.0, 400), 66.0, 3 * 3600)
    session = _brisket(target=93.0, start_temperature=None)
    run = _simulate(session, core, _first(core, 93.0) / 3600 + 0.2)
    after = run.after_rise()
    assert "estimating" not in after
    assert "stall" in after and after[-1] == "done"
    assert len(run.events) == 1
    stall_start = _first(core, 66.0)
    assert run.events[0] > stall_start + STALL_CONFIRM * 60


def test_hold_expires_and_station() -> None:
    """A: no new estimate: held for ETA_HOLD, then estimating; probe in the
    station: estimating at once; done and stall win."""
    tracker = CookTracker()
    session = _session(target=60.0, start_temperature=20.0)
    run = _simulate(session, lambda t: 20 + t / 60, 0.5, tracker=tracker)
    assert run.at(29)[0] == "estimate"
    held = tracker.held
    assert held is not None
    last = run.states[-1][0]
    now = T0.timestamp() + last
    # Readings stop: stale after 5 minutes, the estimate stays ...
    assert tracker.eta(run.session, now + 300) == ("estimate", held.finish, "line")
    end = held.finish.timestamp()
    assert end - now < ETA_HOLD
    assert tracker.eta(run.session, end - 60) == ("estimate", held.finish, "line")
    # ... until its finish has come (0.5.0b5: never a finish in the past) ...
    assert tracker.eta(run.session, end)[0] == "estimating"
    # ... or it is 30 minutes old (a finish still ahead).
    far = HeldEta(T0 + timedelta(hours=3), "line", T0.timestamp())
    waiting = ("estimating", None, None)
    stamp = T0.timestamp() + ETA_HOLD
    assert with_hold(waiting, far, stamp, risen=True)[0] == "estimate"
    assert with_hold(waiting, far, stamp + 1, risen=True) == waiting
    # Probe in the station: estimating at once.
    assert tracker.eta(run.session, now + 60, station=True)[0] == "estimating"
    # Pure rule: done and stall are never replaced, a fresh estimate wins.
    t0 = T0.timestamp()
    old = HeldEta(T0, "line", t0)
    assert with_hold(("done", None, None), old, t0, risen=True) == (
        "done",
        None,
        None,
    )
    assert with_hold(("stall", None, None), old, t0, risen=True)[0] == "stall"
    fresh = ("estimate", T0 + timedelta(hours=1), "newton")
    assert with_hold(fresh, old, t0, risen=True) == fresh
    # Before the rise nothing is held.
    waiting = ("estimating", None, None)
    assert with_hold(waiting, old, t0, risen=False) == waiting


def test_rise_latched_no_flicker_at_threshold() -> None:
    """A/J: once the minute mean is 6 deg C up, readings dipping below the
    threshold do not switch back to estimating."""
    session = _session(target=60.0, start_temperature=20.0)

    def wobble(t: float) -> float:
        # Up to 26.3 in 6 minutes, then +-0.5 around 26.0 while rising.
        if t < 360:
            return 20 + 6.3 * t / 360
        return 26.0 + 0.03 * (t - 360) / 60 + 0.5 * math.sin(t / 20)

    run = _simulate(session, wobble, 0.5, noise=0.0)
    # From the first estimate on (the wobble's first minute of readings can
    # fall: no rate yet), never estimating again.
    first = next(i for i, s in enumerate(run.states) if s[1] == "estimate")
    after = [s[1] for s in run.states[first:]]
    assert after and "estimating" not in after
    # A reading below start + 6 after the rise still gives the estimate.
    readings = _ramp(0.5, 300, start=25.0)
    assert eta_state(session, readings, risen=True)[0] == "estimate"
    assert eta_state(session, readings, risen=False)[0] == "estimating"


def test_held_estimate_survives_restart() -> None:
    """A: the held value is stored with the session and shown at once."""
    tracker = CookTracker()
    session = _session(target=60.0, start_temperature=20.0)
    run = _simulate(session, lambda t: 20 + t / 60, 0.5, tracker=tracker)
    tracker.flush_minute()
    stored = tracker.as_store()
    assert stored["held_eta"]["method"] == "line"
    restored = CookTracker()
    restored.restore(run.session, stored)
    assert restored.held == tracker.held
    assert restored.rise_reached and not restored.readings
    now = T0.timestamp() + run.states[-1][0]
    assert restored.eta(run.session, now + 60)[:2] == ("estimate", tracker.held.finish)
    assert restored.eta(run.session, now + ETA_HOLD + 1)[0] == "estimating"
    # Unusable stored values are ignored.
    assert HeldEta.from_dict({"finish": "x", "method": "line", "at": 1}) is None
    assert HeldEta.from_dict({"finish": T0.isoformat(), "method": "?", "at": 1}) is None
    assert HeldEta.from_dict(None) is None


async def test_held_estimate_after_restart_in_home_assistant(
    hass: HomeAssistant, entry: MockConfigEntry, no_ble, hass_storage, freezer
) -> None:
    """A: after a restart the stored estimate shows without readings and
    goes back to estimating once it is ETA_HOLD old."""
    freezer.move_to(T0 + timedelta(hours=1))
    session = _session(target=80.0, start_temperature=20.0)
    finish = T0 + timedelta(hours=2)
    at = (T0 + timedelta(minutes=55)).timestamp()
    hass_storage[session_storage_key(entry.entry_id)] = {
        "version": 1,
        "minor_version": 1,
        "key": session_storage_key(entry.entry_id),
        "data": {
            "session": session.as_dict(),
            "curve": [[i * 60, 20.0 + i] for i in range(55)],
            "held_eta": {"finish": finish.isoformat(), "method": "line", "at": at},
        },
    }
    coord = await _setup(hass, entry)
    # (The finish sensor needs the connection; the ETA comes from the session.)
    assert _state(hass, ETA) == "estimate"
    assert hass.states.get(ETA).attributes["method"] == "line"
    assert coord.session_eta == ("estimate", finish, "line")
    freezer.tick(ETA_HOLD)
    async_fire_time_changed(hass)
    await hass.async_block_till_done()
    assert _state(hass, ETA) == "estimating"


# ------------------------------------------------------------ B: re-seat


def test_drop_end() -> None:
    t0 = T0.timestamp()
    rising = [(t0 + i * 5, 60 + 0.01 * i) for i in range(60)]
    assert drop_end(rising) is None
    # Pulled: 66 -> 45 within a minute, re-seated: back to 65.
    pulled = [(t0 + i * 5, 66.0) for i in range(12)]
    pulled += [(t0 + 60 + i * 5, 66 - 1.75 * (i + 1)) for i in range(12)]
    low_t = pulled[-1][0]
    pulled += [(low_t + (i + 1) * 5, 45 + 2.0 * (i + 1)) for i in range(10)]
    pulled += [(pulled[-1][0] + (i + 1) * 5, 65.0) for i in range(40)]
    assert drop_end(pulled) == low_t
    # A small dip (2.5 deg C or less) is noise.
    small = [(t, v if v > 63.5 else 63.6) for t, v in pulled]
    assert drop_end(small) is None
    # Still falling (probe out of the food): the newest reading is the end.
    falling = pulled[:24]
    assert drop_end(falling) == falling[-1][0]
    # The rate ignores the readings up to ETA_DROP_SETTLE after the end.
    assert rise_rate(falling) is None
    settled = [(t, v) for t, v in pulled if t >= low_t + ETA_DROP_SETTLE]
    assert rise_rate(pulled) == pytest.approx(rise_rate(settled))


@pytest.mark.parametrize("drop", [10.0, 18.0, 25.0])
@pytest.mark.parametrize("tau", [40, 60])
@pytest.mark.parametrize("oven", [110.0, None])
def test_reseat_holds_the_estimate(drop: float, tau: int, oven: float | None) -> None:
    """B: probe pulled for 30 s and re-seated while rising (rebound time
    constant ``tau`` s): the estimate before the pull is held until a full
    5-minute window of readings exists from ETA_DROP_SETTLE after the
    lowest reading on; also when the first falling reading was not yet
    recognised as a drop (10 deg C: -1.7 deg C after 5 s). The first fresh
    estimate is within 17 minutes of the one before the pull (measured:
    2 to 17 min)."""
    core = _newton(110.0, 4.0, 400)
    pull = 150 * 60

    def probe(t: float) -> float:
        if t < pull:
            return core(t)
        if t < pull + 30:
            return core(pull) - (t - pull) * drop / 30  # cools in the air
        low = core(pull) - drop
        return core(t) + (low - core(t)) * math.exp(-(t - pull - 30) / tau)

    session = _brisket(target=93.0, oven_temperature=oven, start_temperature=None)
    run = _simulate(session, probe, 2.9)
    assert "estimating" not in run.after_rise()
    held = run.at(150)[1]
    changed = [
        (t, finish)
        for t, state, finish, *_ in run.states
        if t > pull and state == "estimate" and finish != held
    ]
    # Only the very first falling reading, before it is recognised as a
    # drop (10 deg C case), can show a changed time; the next reading
    # brings the held one back.
    early = [c for c in changed if c[0] < pull + 30 + ETA_DROP_SETTLE + 300]
    assert len(early) <= (1 if drop < 15 else 0)
    fresh = next(c for c in changed if c not in early)
    # Held up to the lowest reading (pull + 30 s) + 420 s + 300 s.
    # (+1 minute: the finish shown changes at most once a minute.)
    assert pull + 30 + ETA_DROP_SETTLE + 300 <= fresh[0] <= pull + 14 * 60
    assert abs((fresh[1] - held).total_seconds()) <= 17 * 60
    for minute in range(151, 174):
        assert run.at(minute)[0] == "estimate"


# ------------------------------------------------------------ C/D


def test_end_phase_rate_and_cap() -> None:
    """C/D: rate 0 or less, or a result beyond 24 h: the last estimate is
    held; with no estimate before, estimating."""
    session = _session(target=90.0, start_temperature=30.0)
    flat = _ramp(0.0, 300, start=89.0)
    assert eta_state(session, flat, risen=True)[0] == "estimating"
    t0 = T0.timestamp()
    held = HeldEta(T0 + timedelta(minutes=30), "line", flat[-1][0] - 60)
    state = eta_state(session, flat, risen=True)
    assert with_hold(state, held, flat[-1][0], risen=True) == (
        "estimate",
        held.finish,
        "line",
    )
    # Newton beyond the cap.
    oven = session.with_(oven_temperature=120.0)
    slow = _ramp(0.005, 300, start=70.0)
    remaining = (120 - 70) / (0.005 / 60) * math.log(50 / 30)
    assert remaining > ETA_MAX_REMAINING
    assert eta_state(oven, slow, newton=True, risen=True)[0] == "estimating"
    del t0


# ------------------------------------------------------------ E: reconnect


def test_eta_stall_before_empty_readings() -> None:
    """E: stall and done are known without readings (after a restart)."""
    session = _session(target=60.0, start_temperature=20.0)
    assert eta_state(session, [], stalled=True) == ("stall", None, None)
    assert eta_state(session.with_(reached_at=T0), [], stalled=True)[0] == "done"
    assert eta_state(session, []) == ("estimating", None, None)


async def test_readings_kept_on_disconnect(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    """E: a disconnect keeps the readings: after a short drop-out the
    estimate continues at once, no 2 minutes of new data needed."""
    coord = await _start(hass, entry, freezer, target=70)
    _feed(hass, coord, freezer, lambda t: 40 + t / 60, 10 * 60)
    assert _state(hass, ETA) == "estimate"
    count = len(coord.tracker.readings)
    client = coord._client
    coord._async_handle_disconnect(client)
    await hass.async_block_till_done()
    assert len(coord.tracker.readings) == count
    assert _state(hass, ETA) == "estimate"
    freezer.tick(20)
    coord._client = client
    _feed(hass, coord, freezer, lambda t: 50.3 + t / 60, 10, step=10)
    eta = coord.session_eta
    assert eta is not None and eta[0] == "estimate"
    assert coord.tracker.held is not None
    assert coord.tracker.held.at == coord.tracker.readings[-1][0]


# ------------------------------------------------------------ F: stall


def test_short_plateau_is_no_stall() -> None:
    """F: a plateau shorter than the confirmation never shows as stall, sets
    no stall_seen and fires nothing; meanwhile the estimate is held."""
    core = _with_stall(_newton(110.0, 4.0, 400), 66.0, 12 * 60, floor=0.02)
    session = _brisket(target=93.0, start_temperature=None)
    run = _simulate(session, core, 9)
    assert "stall" not in run.after_rise()
    assert "estimating" not in run.after_rise()
    assert not run.tracker.stall_seen and run.events == []


def test_stall_pending_holds_the_estimate() -> None:
    """F: while the stall is being confirmed eta_state gives no number
    (pending), so the held estimate shows."""
    session = _brisket()
    readings = _ramp(0.04, 300, start=66.0)
    assert eta_state(session, readings, risen=True)[0] == "estimate"
    assert eta_state(session, readings, risen=True, pending=True)[0] == ("estimating")
    assert StallState(count=3).pending and not StallState(True).pending


# ------------------------------------------------------------ G: re-seat max


def test_stall_after_reseat_uses_the_new_level() -> None:
    """G: re-seated 3 deg C lower during a plateau, the stall is measured
    against the maximum since the drop, not the old one."""
    session = _brisket()
    reseat = _curve((0.5, 68), (0.0, 5), (-3.0, 1), (0.0, 60))
    assert reference_max(reseat, 20.0) == pytest.approx(reseat[-1][1])
    assert reference_max(reseat[:70], 20.0) == pytest.approx(64.0)
    flags = _run_stall(session, reseat)
    assert any(flags[95:])
    # A stalled cook re-seated lower does not leave the stall by the gap.
    plateau = _curve((0.5, 70), (0.0, 40), (-3.0, 1), (0.0, 30))
    state = StallState()
    for i in range(len(plateau)):
        part = plateau[: i + 1]
        state = update_stall(state, session, part, peak_rate(part, 20.0))
        if i == 110:
            assert state.stalled
    assert state.stalled
    # Without a drop the whole maximum (since the rise) counts.
    falling = _curve((0.5, 70), (-0.3, 5), (0.0, 30))
    assert reference_max(falling, 20.0) == pytest.approx(65.0)
    assert not stall_condition(session, falling, peak_rate(falling, 20.0))


def test_pull_during_stall_holds_it() -> None:
    """A pulled probe (drop below 60 deg C) does not end the stall while the
    10-minute window touches the drop; re-seated, the stall continues."""
    session = _brisket()
    curve = _curve((0.5, 70), (0.0, 30), (-15.0, 1), (15.0, 1), (0.0, 30))
    state = StallState()
    flags = []
    for i in range(len(curve)):
        part = curve[: i + 1]
        state = update_stall(state, session, part, peak_rate(part, 20.0))
        flags.append(state.stalled)
    entered = flags.index(True)
    assert entered < 100
    assert all(flags[entered:])


# ------------------------------------------------------------ I: own acks


async def test_own_target_write_is_no_app_restart(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    """I: raising the goal of a done cook from Home Assistant keeps the cook
    (only the Inkbird app's restart starts a new one)."""
    coord = await _start(hass, entry, freezer, target=50, food_index=STEAK)
    _feed(hass, coord, freezer, lambda t: 40 + t / 60, 10 * 60)
    _feed(hass, coord, freezer, lambda t: 50 - t / 60, 10 * 60)  # resting
    old = coord.session
    assert old.reached_at is not None
    await hass.services.async_call(
        "number",
        "set_value",
        {"entity_id": "number.int_11i_b_target_temperature", "value": 70},
        blocking=True,
    )
    await hass.async_block_till_done()
    assert coord.session.started == old.started
    assert coord.session.target == 70.0
    assert coord.session.reached_at is None  # goal raised: not done any more
    assert coord.cook_history == []
    assert not coord._own_write


# ------------------------------------------------------------ H: resource


async def test_resource_ensured_from_setup_entry(
    hass: HomeAssistant, entry: MockConfigEntry, no_ble
) -> None:
    """H: a deleted card resource comes back with the entry setup (once)."""
    assert await async_setup_component(hass, "lovelace", {})
    resources = hass.data["lovelace"].resources
    await resources.async_load()
    resources.loaded = True
    await _setup(hass, entry)
    await hass.async_block_till_done()

    def ours() -> list[dict[str, Any]]:
        return [r for r in resources.async_items() if r["url"].startswith(CARD_URL)]

    assert len(ours()) == 1
    await resources.async_delete_item(ours()[0]["id"])
    assert await hass.config_entries.async_reload(entry.entry_id)
    await hass.async_block_till_done()
    assert len(ours()) == 1
    # Idempotent: setup and ensure again, still one.
    await frontend.async_ensure_card_resource(hass)
    await hass.async_block_till_done()
    assert len(ours()) == 1


async def test_resource_removed_ignoring_ignored_entries(
    hass: HomeAssistant, entry: MockConfigEntry, no_ble
) -> None:
    """H: an ignored discovery entry does not keep the resource alive."""
    assert await async_setup_component(hass, "lovelace", {})
    resources = hass.data["lovelace"].resources
    await resources.async_load()
    resources.loaded = True
    MockConfigEntry(
        domain=DOMAIN,
        source=SOURCE_IGNORE,
        unique_id="AA:BB:CC:DD:EE:FF",
        data={},
    ).add_to_hass(hass)
    await _setup(hass, entry)
    await hass.async_block_till_done()
    assert any(r["url"].startswith(CARD_URL) for r in resources.async_items())
    assert await hass.config_entries.async_remove(entry.entry_id)
    await hass.async_block_till_done()
    assert not any(r["url"].startswith(CARD_URL) for r in resources.async_items())


# ------------------------------------------------------------ L: README


async def test_readme_stall_template_translates_the_food(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    """L: the README's notification example shows the food's name."""
    await _start(hass, entry, freezer, target=93, food_index=BRISKET)
    await hass.async_block_till_done()
    assert _state(hass, "sensor.int_11i_b_food") == "beef_brisket"
    rendered = Template(
        "{{ state_translated('sensor.int_11i_b_food') }}", hass
    ).async_render()
    assert rendered == "Beef brisket"


async def test_late_ack_of_own_write_is_no_app_restart(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    """I: a set_target that timed out and is answered late is still ours."""
    coord = await _start(hass, entry, freezer, target=50, food_index=STEAK)
    _feed(hass, coord, freezer, lambda t: 40 + t / 60, 10 * 60)
    _feed(hass, coord, freezer, lambda t: 50 - t / 60, 10 * 60)  # resting
    old = coord.session
    assert old.reached_at is not None
    device = coord._client.device
    device.answer = False
    call = hass.async_create_task(
        hass.services.async_call(
            "number",
            "set_value",
            {"entity_id": "number.int_11i_b_target_temperature", "value": 70},
            blocking=True,
        )
    )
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
    assert coord.session.target == 70.0
    assert coord.cook_history == []
    assert coord._failed_write is None


def test_round4_constants() -> None:
    assert ETA_HOLD == 1800
    assert ETA_MAX_REMAINING == 24 * 3600
    assert ETA_DROP_SETTLE == 420
    assert STALL_CONFIRM == 20
    assert STALL_NEWTON_EXIT_FRACTION == 0.7
    assert NEWTON_INFLECTION_MINUTES == 3
