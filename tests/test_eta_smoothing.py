"""0.6.0b3: the finish is the median of the last 10 minutes, the plateau is
found earlier, a lower bound is kept for the plateau, and all of it
survives a restart.

Fixtures from real recordings: the first real roast (pork shoulder,
2026-12-06; oven 120 deg C, goal 90.6 deg C, 95.0 deg C from 12:57:01) and
the three water tests of 2026-11-22 (also with a large food and a far goal,
so the stall logic is armed on curves that must never stall).
"""

from __future__ import annotations

import csv
from datetime import datetime, timedelta, timezone
from pathlib import Path
import random
import statistics
from unittest.mock import patch

import pytest

pytest.importorskip("pytest_homeassistant_custom_component")

from test_eta import (
    ETA,
    FINISH,
    _brisket,
    _curve,
    _feed,
    _run_stall,
    _start,
)
from test_eta_hold import _newton, _simulate
from test_forecast_update import _update
from test_integration import MILLIS
from test_session import _session

from custom_components.inkbird_thermometer import coordinator as coord_mod
from custom_components.inkbird_thermometer.presets import LEGACY_FOOD_KEYS
from custom_components.inkbird_thermometer.protocol import MODE_HIGH
from custom_components.inkbird_thermometer.sensor import InkbirdSessionSensor
from custom_components.inkbird_thermometer.session import (
    ETA_SMOOTH_MINUTES,
    METHOD_CURVE,
    METHOD_LINE,
    METHOD_NEWTON,
    STALL_CONFIRM,
    STALL_CONFIRM_MIN_RATE,
    STALL_DIP_RATE,
    STALL_MIN_RATE,
    STALL_TOLERATED_MAX,
    CookSession,
    CookTracker,
    StallState,
    peak_rate,
    stall_condition,
)
from homeassistant.const import STATE_UNKNOWN
from homeassistant.core import HomeAssistant
from homeassistant.util import dt as dt_util

FIXTURES = Path(__file__).parent / "fixtures"
ROAST = FIXTURES / "roast_2026-12-06_pork_shoulder.csv"
ROAST_START = datetime(2026, 12, 6, 7, 29, 16, tzinfo=timezone.utc).timestamp()
# The roast's recorded events (UTC; the recorder gap of the restart at
# 10:19 local lies between 09:17:27 and 09:19:46 UTC).
RESTART = datetime(2026, 12, 6, 9, 19, tzinfo=timezone.utc).timestamp()
RETARGET = datetime(2026, 12, 6, 11, 57, 1, tzinfo=timezone.utc).timestamp()
PORK = LEGACY_FOOD_KEYS.index("pork_shoulder")


@pytest.fixture
def clock():
    """The clock of the auth test vector (as in test_eta)."""
    with patch.object(coord_mod.time, "time_ns", return_value=MILLIS * 1_000_000):
        yield


def _read(path: Path) -> list[tuple[float, float]]:
    with path.open() as handle:
        return [(float(t), float(v)) for t, v in csv.reader(handle)]


class Replay:
    """A recorded cook fed into a CookTracker the way the coordinator does,
    one sample of the ETA per wall-clock minute (or per reading)."""

    def __init__(
        self,
        path: Path,
        start: float,
        target: float,
        *,
        food_index: int | None = None,
        oven: float | None = None,
        restart_at: float | None = None,
        retarget: tuple[float, float] | None = None,
        per_reading: bool = False,
        until: float | None = None,
        shift: float = 0.0,
    ) -> None:
        self.rows: list[tuple[float, str, datetime | None, str | None]] = []
        self.raw: list[datetime | None] = []
        self.at_least: list[datetime | None] = []
        self.events: list[float] = []
        self.session = CookSession(
            started=dt_util.utc_from_timestamp(start),
            mode=MODE_HIGH,
            target=target,
            low=None,
            start_temperature=None,
            food_index=food_index,
            oven_temperature=oven,
        )
        self.tracker = CookTracker()
        # ``shift``: every reading later by this many seconds (the minute grid
        # of the curve moves against the recorded one).
        readings = [
            (t + shift, v)
            for t, v in _read(path)
            if t + shift >= start and (until is None or t + shift <= until)
        ]
        self.goal_at = [(start, target)]
        next_minute = int(readings[0][0] // 60 + 1) * 60
        for t, value in readings:
            if per_reading:
                self._sample(t)
            else:
                while next_minute <= t:
                    self._sample(float(next_minute))
                    next_minute += 60
            if restart_at is not None and t >= restart_at:
                restart_at = None
                self.restart()
            if retarget is not None and t >= retarget[0]:
                self.session = self.session.with_(target=retarget[1])
                self.tracker.goal_changed(self.session)
                self.goal_at.append((retarget[0], retarget[1]))
                retarget = None
            result = self.tracker.add_reading(
                self.session, dt_util.utc_from_timestamp(t), value
            )
            if result.changes:
                self.session = self.session.with_(**result.changes)
            if result.stall_event:
                self.events.append(t)
        self.readings = readings

    def restart(self) -> None:
        """A restart: the store is written, the tracker is built anew."""
        import json

        self.tracker.flush_minute()
        stored = json.loads(json.dumps(self.tracker.as_store()))
        self.tracker = CookTracker()
        self.tracker.restore(self.session, stored)

    def _sample(self, now: float) -> None:
        eta = self.tracker.eta(self.session, now)
        assert eta is not None
        self.rows.append((now, eta[0], eta[1], eta[2]))
        self.raw.append(getattr(self.tracker, "raw_finish", None))
        self.at_least.append(getattr(self.tracker, "at_least", None))

    def finishes(self) -> list[tuple[float, datetime]]:
        return [(t, f) for t, _, f, _ in self.rows if f is not None]

    def jumps(self, series: list[tuple[float, datetime]] | None = None) -> list[float]:
        """Minutes between consecutive shown finishes."""
        series = series if series is not None else self.finishes()
        return [abs((b - a).total_seconds()) / 60 for (_, a), (_, b) in zip(series, series[1:])]


@pytest.fixture(scope="module")
def roast() -> Replay:
    return Replay(ROAST, ROAST_START, 90.6, food_index=PORK, oven=120.0)


def _local(replay_time: float) -> str:
    return datetime.fromtimestamp(replay_time, timezone.utc).strftime("%H:%M")


# ------------------------------------------------------------ the median


def test_roast_finish_is_calm(roast: Replay) -> None:
    """Real roast: the shown finish no longer jumps by hours. (The raw
    estimates, kept as the attribute, show what it was: more than ten jumps
    of an hour or more in the same minutes; 25 before the change, which
    also counted the hold.)"""
    jumps = roast.jumps()
    assert sum(1 for j in jumps if j >= 60) <= 5
    assert sum(1 for j in jumps if j >= 10) <= 40
    raw = [(t, r) for (t, *_), r in zip(roast.rows, roast.raw) if r is not None]
    assert sum(1 for j in roast.jumps(raw) if j >= 60) >= 10
    # Start sequence: no number first, a number once the rise has settled.
    assert roast.rows[0][1] == "estimating" and roast.rows[0][2] is None
    assert roast.finishes()


def test_finish_changes_at_most_once_a_minute() -> None:
    """The median moves with the minute's estimate, the hold rule stays: of
    all readings of a minute only the first can change the finish."""
    run = Replay(ROAST, ROAST_START, 90.6, food_index=PORK, oven=120.0, per_reading=True)
    seen: dict[int, set[datetime]] = {}
    for t, _, finish, _ in run.rows:
        if finish is not None:
            seen.setdefault(int(t // 60), set()).add(finish)
    # One exception is allowed for the hand-over from a held estimate (a
    # probe drop settling) to the first live one inside a minute.
    assert max(len(v) for v in seen.values()) <= 2
    assert sum(1 for v in seen.values() if len(v) > 1) <= 3
    # Never at or before the minute it is shown in.
    assert all(f.timestamp() > t for t, f in run.finishes())


def test_median_unit() -> None:
    """The median of the last ETA_SMOOTH_MINUTES minutes, one entry per
    minute, rounded to the minute, never at or before now."""
    tracker = CookTracker()
    base = 1_000_000 * 60  # a whole minute
    raws = [100, 100, 100, 500, 100, 100, 900, 100, 100, 100, 100, 100]
    for i, minutes in enumerate(raws):
        stamp = base + i * 60 + 5
        tracker._remember_raw(stamp, dt_util.utc_from_timestamp(base + minutes * 60), METHOD_NEWTON)
        # A second estimate in the same minute does not enter.
        tracker._remember_raw(stamp + 20, dt_util.utc_from_timestamp(base + 9999 * 60), METHOD_NEWTON)
    assert len(tracker._smooth) == ETA_SMOOTH_MINUTES
    now = base + 11 * 60 + 30
    assert tracker.smoothed_finish(now) == dt_util.utc_from_timestamp(base + 100 * 60)
    # The window is counted in minutes from now: after 4 more minutes
    # without estimates only the newer entries count.
    later = now + 4 * 60
    kept = [f for m, f, _ in tracker._smooth if m > int(later // 60) - ETA_SMOOTH_MINUTES]
    assert len(kept) == ETA_SMOOTH_MINUTES - 4
    assert tracker.smoothed_finish(later) is not None
    # No entries, no raw value: no finish; the raw one stands in.
    empty = CookTracker()
    assert empty.smoothed_finish(now) is None
    raw = dt_util.utc_from_timestamp(now + 600)
    assert empty.smoothed_finish(now, raw) == dt_util.utc_from_timestamp(round((now + 600) / 60) * 60)
    # Median finish in the past (old entries, estimate close): next minute.
    old = CookTracker()
    old._remember_raw(base, dt_util.utc_from_timestamp(base + 120), METHOD_LINE)
    assert old.smoothed_finish(base + 5 * 60 + 10) == dt_util.utc_from_timestamp(base + 6 * 60)


def test_median_restarts_on_goal_method_and_done() -> None:
    tracker = CookTracker()
    session = _session()
    now = 1_000_000 * 60
    tracker._remember_raw(now, dt_util.utc_from_timestamp(now + 600), METHOD_LINE)
    tracker._remember_raw(now + 60, dt_util.utc_from_timestamp(now + 700), METHOD_LINE)
    assert len(tracker._smooth) == 2
    # Another method: the earlier estimates were another model's.
    tracker._remember_raw(now + 120, dt_util.utc_from_timestamp(now + 800), METHOD_CURVE)
    assert [m for m, _, _ in tracker._smooth] == [int(now // 60) + 2]
    # A new goal or oven temperature: everything for the old one is gone.
    tracker.at_least = dt_util.utc_from_timestamp(now)
    tracker.goal_changed(session)
    assert not tracker._smooth and tracker.at_least is None
    assert tracker.held is None and tracker.raw_finish is None


def test_roast_target_change_starts_a_new_median() -> None:
    """The 95 deg C goal of 12:57: no estimate of the old goal enters the
    median of the new one."""
    run = Replay(
        ROAST,
        ROAST_START,
        90.6,
        food_index=PORK,
        oven=120.0,
        retarget=(RETARGET, 95.0),
        until=RETARGET + 45 * 60,
    )
    assert run.tracker._smooth
    assert all(at >= RETARGET for _, _, at in run.tracker._smooth)
    after = [(t, f) for t, f in run.finishes() if t > RETARGET]
    assert after and all(f.timestamp() > t for t, f in after)


def test_done_clears_the_median(roast: Replay) -> None:
    assert roast.rows[-1][1] == "done"
    assert not roast.tracker._smooth and roast.tracker.at_least is None


@pytest.mark.parametrize(("oven", "tau"), [(110.0, 300.0), (140.0, 600.0)])
def test_synthetic_roasts_are_calm(oven: float, tau: float) -> None:
    """Noisy synthetic Newton cooks (two ovens, two time constants): from
    the median's first full window on no step of the shown finish is
    larger than a tenth of the remaining time (at least 1 minute)."""
    session = _session(
        target=90.0, start_temperature=None, oven_temperature=oven, food_index=PORK
    )
    run = _simulate(session, _newton(oven, 5.0, tau), 6, noise=0.1, step=7)
    finishes = [
        (t, f)
        for t, state, f, _, risen, _ in run.states
        if state == "estimate" and f is not None and risen and t % 60 < 7
    ]
    settled = [(t, f) for t, f in finishes if t > finishes[0][0] + 12 * 60]
    steps = [
        (abs((b - a).total_seconds()) / 60, (a.timestamp() - ta) / 60)
        for (ta, a), (_, b) in zip(settled, settled[1:])
        if a.timestamp() > ta
    ]
    assert steps
    assert all(step <= 0.1 * max(remaining, 10) for step, remaining in steps)
    assert statistics.median(step for step, _ in steps) <= 2


# ------------------------------------------------------------ plateau


def test_roast_plateau_is_found(roast: Replay) -> None:
    """The plateau of the roast (80.6 to 81.4 deg C from 10:20 to 10:52 UTC,
    11:20 to 11:52 local): found after the confirmation, held until the
    rise is back; no stall before (the old code never saw it)."""
    stall = [t for t, state, *_ in roast.rows if state == "stall"]
    assert 10 <= len(stall) <= 25
    assert "10:20" <= _local(stall[0]) <= "10:50"
    assert _local(stall[-1]) <= "10:56"
    assert len(roast.events) == 1
    # No number in the plateau (as before) ...
    assert all(f is None for _, state, f, _ in roast.rows if state == "stall")
    # ... but the lower bound the card shows: constant, from the stall on.
    bounds = {a for (t, state, *_), a in zip(roast.rows, roast.at_least) if state == "stall"}
    assert len(bounds) == 1 and None not in bounds
    assert min(bounds) > dt_util.utc_from_timestamp(stall[0]) - timedelta(hours=1)


REACHED = next(t for t, v in _read(ROAST) if t >= ROAST_START and v >= 90.6)


@pytest.mark.parametrize("shift", [15.0, 20.0, 30.0, 45.0])
def test_roast_plateau_does_not_depend_on_the_minute_grid(shift: float) -> None:
    """The same recording with every reading 15 to 45 s later (the curve's
    minute means move): the dip at the start of the plateau still meets the
    confirmation (0.6.0b3 before: the first dip minute at -0.0245 or -0.0218
    deg C/min restarted it; plateau of 0 to 6 minutes instead of 13 or more,
    and "not before" 18:24 or 20:00 local for a finish at 13:56)."""
    run = Replay(ROAST, ROAST_START, 90.6, food_index=PORK, oven=120.0, shift=shift)
    stall = [i for i, (_, state, *_) in enumerate(run.rows) if state == "stall"]
    assert stall
    bound = run.at_least[stall[0]]
    assert bound is not None
    # The bound is the smoothed finish before the plateau: not later than
    # the real finish (the cook reached its goal at REACHED), not hours early.
    assert dt_util.utc_from_timestamp(REACHED - 3600) <= bound <= dt_util.utc_from_timestamp(REACHED)
    assert len(stall) >= 13
    assert len(run.events) == 1
    assert sum(j >= 60 for j in run.jumps()) <= 2


def test_at_least_ignores_estimates_made_after_the_candidate_began() -> None:
    """The bound is the estimate held when the plateau candidate began, not
    one made later in a dip whose confirmation started over (made by Newton
    on a falling probe, hours too late). The restart of the confirmation is
    forced here at the dip's third minute."""
    session = CookSession(
        started=dt_util.utc_from_timestamp(ROAST_START), mode=MODE_HIGH, target=90.6,
        low=None, start_temperature=None, food_index=PORK, oven_temperature=120.0,
    )
    tracker = CookTracker()
    before = None
    abandoned = False
    ten_twenty = datetime(2026, 12, 6, 10, 20, tzinfo=timezone.utc).timestamp()
    for t, value in _read(ROAST):
        if t < ROAST_START:
            continue
        was_pending = tracker.stall.pending
        result = tracker.add_reading(session, dt_util.utc_from_timestamp(t), value)
        if result.changes:
            session = session.with_(**result.changes)
        if not was_pending and tracker.stall.pending and before is None and t > ten_twenty:
            before = tracker.held
        if not abandoned and tracker.stall.tolerated >= 3:
            abandoned = True
            tracker.stall = StallState()  # the confirmation starts over
        if tracker.stall.stalled:
            break
    assert before is not None and abandoned and tracker.stall.stalled
    # Estimates made in the dip are much later than the one before it ...
    assert tracker.held.finish > before.finish + timedelta(minutes=30)
    # ... and are not the bound.
    assert tracker.at_least == before.finish


def test_roast_at_least_is_the_last_shown_finish(roast: Replay) -> None:
    """The lower bound is the finish shown right before the plateau."""
    index = next(i for i, (_, state, *_) in enumerate(roast.rows) if state == "stall")
    before = [f for _, _, f, _ in roast.rows[:index] if f is not None][-1]
    assert roast.at_least[index] == before
    # It ends with the stall.
    after = next(i for i in range(index, len(roast.rows)) if roast.rows[i][1] != "stall")
    assert roast.at_least[after] is None


@pytest.mark.parametrize(
    ("path", "start", "goal", "start_c"),
    [
        ("water_2026-11-22.csv", 1795367854.0, 95.0, 20.79),
        ("water_2026-11-22_low_stove.csv", 1795374662.0, 95.0, 17.28),
        ("water_2026-11-22_low_stove.csv", 1795374662.0, 70.0, 17.28),
        ("water_2026-11-22_power_down.csv", 1795378715.0, 95.0, 20.04),
    ],
)
def test_water_tests_have_no_false_plateau(
    path: str, start: float, goal: float, start_c: float
) -> None:
    """The three water tests, armed with a large food (they can stall) and
    a far goal or the real one: not one plateau minute, with or without an
    oven temperature."""
    for oven in (None, 120.0):
        run = Replay(FIXTURES / path, start, goal, food_index=PORK, oven=oven)
        assert not [1 for _, state, *_ in run.rows if state == "stall"], (path, oven)
        assert not run.events


def test_plateau_limits() -> None:
    """Upper bound 85 deg C, goal at least 5 deg C away, a short slight dip
    does not break the confirmation (but entering stays strict)."""
    # Plateau at ~84 deg C: found; at ~86: not.
    assert any(_run_stall(_brisket(target=95.0), _curve((0.5, 108), (0.02, 40), start=30)))
    high = _curve((0.5, 112), (0.02, 40), start=30)
    assert not any(_run_stall(_brisket(target=99.0), high))
    # Goal 5.5 deg C above the plateau: found; 4.5: not.
    flat = _curve((0.5, 70), (0.0, 40))
    assert any(_run_stall(_brisket(target=65.0 + 5.5), flat))
    assert not any(_run_stall(_brisket(target=65.0 + 4.5), flat))
    # A short dip while confirming (10-minute rate down to about -0.05):
    # confirmed; with the strict entry rate for the confirmation too, not.
    dip = _curve((0.5, 70), (0.0, 12), (-0.05, 8), (0.0, 20))
    session = _brisket()
    assert any(_run_stall(session, dip))
    with patch(
        "custom_components.inkbird_thermometer.session.STALL_CONFIRM_MIN_RATE",
        STALL_MIN_RATE,
    ):
        assert not any(_run_stall(session, dip)[: len(_curve((0.5, 70), (0.0, 12), (-0.05, 8))) + 2])
    # Entering in a slow fall never happens (the window lies in the fall).
    fall = _curve((0.5, 70), (-0.03, 60))
    assert not any(
        stall_condition(session, fall[: i + 1], peak_rate(fall[: i + 1], 20.0))
        for i in range(81, len(fall))
    )
    assert STALL_CONFIRM == 10 and STALL_CONFIRM_MIN_RATE == -0.07


@pytest.mark.parametrize("flat", [0, 1, 2, 3])
@pytest.mark.parametrize("fall", [-0.02, -0.03, -0.06])
def test_turn_into_slow_cooling_is_never_a_stall(fall: float, flat: int) -> None:
    """A probe turning from rising to a slow cooling passes the entry band
    once (the 10-minute rate crosses -0.01 .. 0.05) and afterwards the dip
    tolerance would carry it to the confirmation: it must not complete. The
    whole run counts (the stall flag is what fires the event and sets
    ``finish_at_least``), not only the part below the maximum."""
    session = _brisket()
    phases = [(0.5, 70)] + ([(0.0, flat)] if flat else []) + [(fall, 90)]
    curve = _curve(*phases)
    assert not any(_run_stall(session, curve)), (fall, flat)


def _noisy(
    values: list[float], noise: float, seed: int
) -> list[tuple[int, float]]:
    """Per-minute curve with uniform noise (+-``noise`` deg C), rounded to the
    probe's 0.1 deg C like the coordinator's curve. Seeded: deterministic."""
    rng = random.Random(seed)
    return [(i * 60, round(v + rng.uniform(-noise, noise), 1)) for i, v in enumerate(values)]


def _values(*phases: tuple[float, int], start: float = 30.0) -> list[float]:
    """Exact per-minute values from (deg C per minute, minutes) phases."""
    values = [start]
    for rate, minutes in phases:
        for _ in range(minutes):
            values.append(values[-1] + rate)
    return values


@pytest.mark.parametrize("noise", [0.05, 0.1])
@pytest.mark.parametrize("fall", [-0.015, -0.02, -0.025, -0.03])
def test_noisy_slow_cooling_is_never_a_stall(fall: float, noise: float) -> None:
    """A probe that rises, then cools slowly with per-minute noise (the
    roast's is about 0.07 deg C): the 10-minute rate hovers at the edge of
    the plateau band. The dip tolerance must not carry that to a stall."""
    session = _brisket()
    values = _values((0.5, 70), (fall, 120))
    for seed in range(12):
        assert not any(_run_stall(session, _noisy(values, noise, seed))), (fall, noise, seed)


@pytest.mark.parametrize("noise", [0.0, 0.05, 0.1])
@pytest.mark.parametrize("rerise", [0.3, 0.08])
@pytest.mark.parametrize(("fall", "minutes"), [(-0.02, 20), (-0.03, 25), (-0.05, 15)])
def test_gentle_fall_then_rerise_is_never_a_stall(
    fall: float, minutes: int, rerise: float, noise: float
) -> None:
    """Oven off for a while (gentle fall), then on again: the turn back
    passes the entry band, but the fall before it was no dip."""
    session = _brisket()
    values = _values((0.5, 70), (0.0, 2), (fall, minutes), (rerise, 40))
    for seed in range(8) if noise else [0]:
        curve = _noisy(values, noise, seed) if noise else _curve(
            (0.5, 70), (0.0, 2), (fall, minutes), (rerise, 40)
        )
        assert not any(_run_stall(session, curve)), (fall, minutes, rerise, noise, seed)


@pytest.mark.parametrize(("chamber", "off"), [(65.0, 15), (60.0, 15)])
def test_smoker_fire_dies_and_is_relit_is_no_stall(chamber: float, off: int) -> None:
    """Core with a 150-minute time constant in a smoker whose chamber drops
    to ``chamber`` deg C for ``off`` minutes and is lit again: the core cools
    slowly and rises again, no plateau."""
    values = [30.0]
    air = 110.0
    for minute in range(420):
        air += ((chamber if 85 <= minute < 85 + off else 110.0) - air) / 5.0
        values.append(values[-1] + (air - values[-1]) / 150.0)
    curve = [(i * 60, round(v, 1)) for i, v in enumerate(values)]
    assert not any(_run_stall(_brisket(), curve))


def test_dip_longer_than_a_dip_is_no_plateau() -> None:
    """Dip minutes are capped: a plateau whose 10-minute rate then stays
    below the entry band for longer than STALL_TOLERATED_MAX minutes starts
    over instead of waiting indefinitely."""
    session = _brisket()
    curve = _curve((0.5, 70), (0.0, 12), (-0.04, 40), (0.0, 30))
    assert not any(_run_stall(session, curve)[: len(curve) - 30])
    assert STALL_TOLERATED_MAX == 8 and STALL_DIP_RATE == -0.025


@pytest.mark.parametrize(("fall", "minutes"), [(-0.04, 15), (-0.05, 15)])
def test_dip_straight_into_a_rerise_is_never_a_stall(fall: float, minutes: int) -> None:
    """A fall at -0.04/-0.05 deg C/min for 15 minutes right after the rise
    (no flat part), then a steady re-rise at 0.3 deg C/min, with per-minute
    noise: the 10-minute rate passes the plateau band on its way up, but the
    last minutes already rise (0.6.0b3 before: 2-3 minute stalls in up to 17
    of 80 seeds, and the once-per-cook event)."""
    session = _brisket()
    values = _values((0.5, 70), (fall, minutes), (0.3, 40))
    for seed in range(100, 180):
        assert not any(_run_stall(session, _noisy(values, 0.1, seed))), (fall, seed)


def test_plateau_still_confirms_after_a_turn_check() -> None:
    """The completion needs a minute that meets the strict entry rate, a
    plateau (flat, then a short slight dip) still gets there."""
    session = _brisket()
    plateau = _curve((0.5, 70), (0.0, 12), (-0.05, 8), (0.0, 20))
    flags = _run_stall(session, plateau)
    assert any(flags) and flags[-1]


def test_smoothing_survives_a_backward_clock_step() -> None:
    """A clock set back must not freeze the buffer: entries from the
    "future" are dropped and the new minutes enter again."""
    tracker = CookTracker()
    base = 1_000_000 * 60
    for i in range(5):
        tracker._remember_raw(
            base + i * 60 + 5, dt_util.utc_from_timestamp(base + 600), METHOD_NEWTON
        )
    back = base + 2 * 60 + 5  # three minutes earlier than the last entry
    tracker._remember_raw(back, dt_util.utc_from_timestamp(base + 900), METHOD_NEWTON)
    assert [m for m, _, _ in tracker._smooth][-1] == int(back // 60)
    assert max(m for m, _, _ in tracker._smooth) <= int(back // 60)
    tracker._remember_raw(back + 60, dt_util.utc_from_timestamp(base + 900), METHOD_NEWTON)
    assert [m for m, _, _ in tracker._smooth][-1] == int(back // 60) + 1
    assert tracker.smoothed_finish(back + 60 + 10) is not None


# ------------------------------------------------------------ restart


def test_restart_keeps_the_finish_calm() -> None:
    """The jump after a restart during a cook (0.6.0b2 live: 1143 minutes
    within 15 minutes after the restart at 10:19). The tracker starts
    without readings; its first rates, from a minute of data, were noise.
    Now the median, stored with the session, carries it over: no larger step
    than an hour and no deviation of more than half an hour from the same
    cook without a restart."""
    plain = Replay(ROAST, ROAST_START, 90.6, food_index=PORK, oven=120.0)
    restarted = Replay(
        ROAST, ROAST_START, 90.6, food_index=PORK, oven=120.0, restart_at=RESTART
    )
    window = [(t, f) for t, f in restarted.finishes() if RESTART <= t <= RESTART + 20 * 60]
    assert window
    assert max(restarted.jumps(window)) < 90
    reference = dict(plain.finishes())
    deviation = [
        abs((f - reference[t]).total_seconds()) / 60
        for t, f in window
        if t in reference
    ]
    assert max(deviation) <= 30


def test_restart_in_the_dip_keeps_the_confirmation_and_the_finish() -> None:
    """A restart in the middle of the dip that opens the roast's plateau
    (store round trip at 10:36:30 UTC): the confirmation goes on (dip count
    and flag are stored); before, it ended, the median had no fresh values
    and the finish jumped 277 minutes with a plateau of 6 minutes."""
    plain = Replay(ROAST, ROAST_START, 90.6, food_index=PORK, oven=120.0)
    at = datetime(2026, 12, 6, 10, 36, 30, tzinfo=timezone.utc).timestamp()
    run = Replay(ROAST, ROAST_START, 90.6, food_index=PORK, oven=120.0, restart_at=at)
    assert sum(state == "stall" for _, state, *_ in run.rows) >= 13
    window = [(t, f) for t, f in run.finishes() if at <= t <= at + 20 * 60]
    assert window
    assert max(run.jumps(window)) <= 30
    reference = dict(plain.finishes())
    assert all(
        abs((f - reference[t]).total_seconds()) <= 30 * 60
        for t, f in window
        if t in reference
    )


def test_dip_state_is_stored_and_old_stores_load() -> None:
    """``stall_tolerated`` and ``stall_deep`` are additive store keys: they
    come back, and a store of 0.6.0b2 without them loads (count kept, no
    dip state)."""
    run = Replay(
        ROAST, ROAST_START, 90.6, food_index=PORK, oven=120.0,
        until=datetime(2026, 12, 6, 10, 34, tzinfo=timezone.utc).timestamp(),
    )
    state = run.tracker.stall
    assert state.pending and state.tolerated > 0 and state.deep
    stored = run.tracker.as_store()
    assert stored["stall_tolerated"] == state.tolerated and stored["stall_deep"] is True
    tracker = CookTracker()
    tracker.restore(run.session, stored)
    assert tracker.stall == state
    old = {k: v for k, v in stored.items() if k not in ("stall_tolerated", "stall_deep")}
    tracker.restore(run.session, old)
    assert tracker.stall.count == state.count
    assert tracker.stall.tolerated == 0 and not tracker.stall.deep
    # Unusable values are ignored; a stalled store keeps no dip state.
    tracker.restore(run.session, {**stored, "stall_tolerated": "x", "stall_deep": 1})
    assert tracker.stall.tolerated == 0 and not tracker.stall.deep
    tracker.restore(run.session, {**stored, "stalled": True})
    assert tracker.stall.stalled and tracker.stall.tolerated == 0


def test_restart_keeps_the_median_and_the_lower_bound() -> None:
    """Median buffer and lower bound are in the session store and come back."""
    run = Replay(
        ROAST, ROAST_START, 90.6, food_index=PORK, oven=120.0,
        # In the middle of the plateau (UTC).
        restart_at=datetime(2026, 12, 6, 10, 45, tzinfo=timezone.utc).timestamp(),
        until=datetime(2026, 12, 6, 10, 48, tzinfo=timezone.utc).timestamp(),
    )
    assert run.tracker.at_least is not None
    stored = run.tracker.as_store()
    assert stored["finish_at_least"] == run.tracker.at_least.isoformat()
    # The tracker of a cook that is estimating (before the plateau).
    early = Replay(ROAST, ROAST_START, 90.6, food_index=PORK, oven=120.0)
    early_tracker = CookTracker()
    early_tracker.restore(early.session, {**stored, "eta_smooth": [[1, 2.0, 3.0], "x", [1, "a", 3], [1, float("nan"), 3]], "eta_smooth_method": METHOD_NEWTON})
    assert list(early_tracker._smooth) == [(1, 2.0, 3.0)]
    assert early_tracker._smooth_method == METHOD_NEWTON


def test_old_store_loads_without_the_new_keys() -> None:
    """A store of 0.6.0b2 has neither the median nor the lower bound."""
    run = Replay(ROAST, ROAST_START, 90.6, food_index=PORK, oven=120.0, per_reading=False)
    stored = {
        k: v
        for k, v in run.tracker.as_store().items()
        if k not in ("eta_smooth", "eta_smooth_method", "finish_at_least")
    }
    tracker = CookTracker()
    tracker.restore(run.session, stored)
    assert not tracker._smooth and tracker.at_least is None
    # Unusable values are ignored too.
    tracker.restore(
        run.session,
        {**stored, "eta_smooth": "x", "eta_smooth_method": 5, "finish_at_least": 7},
    )
    assert not tracker._smooth and tracker.at_least is None
    # And a median without its method is dropped (cannot be attributed).
    tracker.restore(run.session, {**stored, "eta_smooth": [[1, 2.0, 3.0]]})
    assert not tracker._smooth


# ------------------------------------------------------------ Home Assistant


def test_attributes_are_not_recorded() -> None:
    """The merged set HA hands to the recorder (component plus class level)."""
    merged = InkbirdSessionSensor._Entity__combined_unrecorded_attributes
    assert {"forecast", "raw_finish", "finish_at_least"} <= merged


async def test_raw_finish_and_lower_bound_in_home_assistant(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    """cook_eta: ``raw_finish`` while there is an estimate (the number before
    the median), ``finish_at_least`` only in the stall (and while ahead);
    the finish sensor has no value in the plateau; both are in the store."""
    coord = await _start(hass, entry, freezer, target=95, food_index=PORK)
    # 40 -> 65 deg C at 0.5 deg C/min, then a plateau.
    _feed(hass, coord, freezer, lambda t: 40 + t / 120, 50 * 60)
    await hass.async_block_till_done()
    attributes = hass.states.get(ETA).attributes
    assert hass.states.get(ETA).state == "estimate"
    raw = dt_util.parse_datetime(attributes["raw_finish"])
    assert raw is not None and raw > dt_util.utcnow()
    assert "finish_at_least" not in attributes
    assert hass.states.get(FINISH).state != STATE_UNKNOWN
    shown = dt_util.parse_datetime(hass.states.get(FINISH).state)
    assert shown is not None
    # The median of the minute-by-minute estimates is stored.
    store = coord._store_data()
    assert store["eta_smooth"] and store["eta_smooth_method"] == METHOD_LINE
    assert store["finish_at_least"] is None
    _feed(hass, coord, freezer, lambda t: 65 + 0.02 * t / 60, 25 * 60)
    await hass.async_block_till_done()
    assert hass.states.get(ETA).state == "stall"
    attributes = hass.states.get(ETA).attributes
    assert "raw_finish" not in attributes
    bound = dt_util.parse_datetime(attributes["finish_at_least"])
    assert bound == coord.tracker.at_least and bound > dt_util.utcnow()
    assert hass.states.get(FINISH).state == STATE_UNKNOWN
    assert coord._store_data()["finish_at_least"] == bound.isoformat()
    # Once it has passed, it is no bound any more: not shown.
    freezer.tick(timedelta(hours=3))
    coord.async_update_listeners()
    await hass.async_block_till_done()
    assert "finish_at_least" not in hass.states.get(ETA).attributes


async def test_update_cook_starts_a_new_median_in_home_assistant(
    hass: HomeAssistant, entry, no_ble, clock, freezer
) -> None:
    """update_cook with another target: the median of the old goal's
    estimates is gone with the held one, only new estimates enter it."""
    coord = await _start(hass, entry, freezer, target=80, food_index=PORK)
    _feed(hass, coord, freezer, lambda t: 40 + t / 60, 15 * 60)
    await hass.async_block_till_done()
    assert len(coord.tracker._smooth) >= 5
    changed = freezer().timestamp()
    await _update(hass, entry, target=90)
    assert not coord.tracker._smooth and coord.tracker.held is None
    _feed(hass, coord, freezer, lambda t: 55 + t / 60, 3 * 60)
    await hass.async_block_till_done()
    assert coord.tracker._smooth
    assert all(at >= changed for _, _, at in coord.tracker._smooth)
    assert len(coord.tracker._smooth) <= 4
