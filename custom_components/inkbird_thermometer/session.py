"""Cooking session: what is being cooked since when, progress and ETA.

Pure functions and data, no Home Assistant objects, so the math is tested
directly. The coordinator owns the session and persists it.
"""

from __future__ import annotations

from collections import deque
from collections.abc import Sequence
from dataclasses import asdict, dataclass, replace
from datetime import datetime
import itertools
import math
import statistics
from typing import Any, NamedTuple

from homeassistant.util import dt as dt_util

from .presets import (
    DONENESS_KEYS,
    food_key_from_index,
    has_doneness_choice,
    migrate_food_key,
    normalize_food_index,
)
from .protocol import MODE_HIGH, MODE_LOW, MODE_RANGE

# ETA: least-squares line over the readings of the last ETA_WINDOW seconds.
ETA_WINDOW = 300.0
# At least this much data (seconds between first and last reading in the
# window) and this many readings, else no estimate.
ETA_MIN_SPAN = 60.0
ETA_MIN_POINTS = 3
# No estimate until the probe is this many deg C above the start
# temperature: the first minutes (probe settling in the food) say little.
# Decided on the per-minute curve (rise_index), live and after a restart.
ETA_MIN_RISE = 6.0
# Probe settling: after a step (probe put into hot food, 22 -> 35 deg C in
# a minute, at the start or after flat minutes) the reading approaches its
# level exponentially (time constant 40-60 s), and that tail would read as
# a rise. The ETA rate (and the peak rate) start at the end of the first
# minute at or after the rise where the per-minute increase has stopped
# shrinking and is no step (settled_index): in SETTLE_CHECKS minutes in a
# row each increase between SETTLE_RATIO and SETTLE_STEP times the one
# before; a flat or falling minute before the rise never counts. A step's
# tail shrinks to 0.22-0.37 a minute (tau 40-60 s); a steady rise keeps
# its increase, real minutes scatter (live water test 2026-11-22: 2.32 /
# 1.86 / 2.28 / 1.59 / 2.0 deg C). Chosen with the simulations in
# tests/test_forecast_update.py: 0.6 with two checks keeps a tail out
# (first estimates within 6 % noise-free, flat probe with reading noise:
# no estimate), one check or 0.5 let the tail of a slow rise in (10-22 %);
# 2.5 stops a jump after flat minutes (increase from about 0 to 7-13) and
# lets a +-40 % rise through (at most 1.4 / 0.6 = 2.33). A +-30 % rise
# settles within 2 minutes, +-40 % usually. SETTLE_ROUNDING: tolerance
# (deg C/min) for the stored curve's 0.1 deg C rounding. At the latest
# SETTLE_MAX_MINUTES after the rise.
SETTLE_RATIO = 0.6
SETTLE_STEP = 2.5
SETTLE_ROUNDING = 0.1
SETTLE_LEVEL = 0.6
SETTLE_CHECKS = 2
SETTLE_MAX_MINUTES = 10
# Rise on readings (0.5.0b4): RISE_READINGS readings in a row at or above
# the threshold (max(start, lowest minute mean so far) + ETA_MIN_RISE), so
# one noisy reading does not count. Fast path: a steady rise without a
# step counts as settled at that point (steady_rise); a partial minute
# counts in it from STEADY_PARTIAL_S seconds of readings.
RISE_READINGS = 2
STEADY_PARTIAL_S = 20.0
# steady_rise: the top increase (the first at STEADY_TOP of the largest)
# and every one after it at least STEADY_KEEP of the largest (review
# 2026-11-22: neighbour ratios let tails with tau >= 70 s through; 0.75 of
# the peak, validated over tau 40-100 s, step sizes and ramps).
STEADY_TOP = 0.9
STEADY_KEEP = 0.75
# Unrounded minute means stored while the settling is pending.
SETTLE_KEEP = SETTLE_MAX_MINUTES + 5
# No new estimate when the newest reading is older than this (seconds):
# thermometer off or out of range, the last rate says nothing any more.
ETA_STALE_AFTER = 300.0
# A result further away than this (seconds) is no estimate (rate near 0).
ETA_MAX_REMAINING = 86400.0
# After the rise, the last estimate is held (state estimate, same finish
# and method) for up to this many seconds while no new one can be
# computed; only then the state goes back to estimating.
ETA_HOLD = 1800.0
# The finish shown is the median of the raw estimates (one per minute, the
# first valid one of each wall-clock minute) of the last ETA_SMOOTH_MINUTES
# minutes (the raw estimate is Newton on a 5-minute slope: finish ~ 1/slope,
# it wandered by hours with every plateau of the slope).
ETA_SMOOTH_MINUTES = 10
# After a drop of more than ETA_PULL_DROP in the readings (probe pulled or
# re-seated) the rate ignores the readings up to the drop's lowest point
# plus this many seconds (rebound) and needs a full ETA_WINDOW after that.
ETA_DROP_SETTLE = 420.0
# A pulled probe (drops): a drop of more than STALL_MAX_DROP that rebounds
# (half its depth back within PULL_REBOUND_S of its low) or goes deeper
# than ETA_PULL_DROP; while the readings stay below the level before it, it
# counts as one. A shallow dip coming back slowly is none (0.5.0b5: a live
# water test with the stove turned down dipped 3.3 deg C in 35 s; taken
# for a pull, the rate was ignored for 12 minutes and an old finish held).
ETA_PULL_DROP = 5.0
PULL_REBOUND_S = 60.0
# A shallow dip still below the level this long after its low is a pull too
# (the stove-down dip was back in 47 s).
PULL_BACK_S = 120.0
PULL_REBOUND_FRACTION = 0.5
# Readings kept in memory (seconds): the window and enough before it to
# see the high before a drop.
ETA_READINGS_KEEP = 1800.0

# ETA states (sensor cook_eta) and methods (its attribute "method").
ETA_ESTIMATING = "estimating"
ETA_ESTIMATE = "estimate"
ETA_STALL = "stall"
ETA_DONE = "done"
# The curve model's asymptote lies so close to the goal (or below it) that
# no time to it means anything: "the goal may not be reached".
ETA_UNREACHABLE = "unreachable"
ETA_STATES = (ETA_ESTIMATING, ETA_ESTIMATE, ETA_STALL, ETA_DONE, ETA_UNREACHABLE)
METHOD_LINE = "line"
METHOD_NEWTON = "newton"
METHOD_CURVE = "curve"
METHODS = (METHOD_LINE, METHOD_NEWTON, METHOD_CURVE)

# Curve model without an oven temperature (method ``curve``): the per-minute
# curve since the settling (rate_from) is fitted with Newton's law,
# T = A - (A - T0) * e^(-t / tau), the asymptote A free (fit_asymptote).
# Used only when all guards hold (curve_model, eta_state):
# - at least CURVE_FIT_MIN_MINUTES curve points since the settling, in each
#   of the CURVE_FIT_STABLE fits (the water test's A jumped
#   270 -> 135 -> 108 -> 79 -> 86 with 5-9 points, then held 95-112);
# - those fits agree on the time from the newest point to the goal (their
#   spread at most CURVE_FIT_TOLERANCE of the shortest): A and tau trade
#   off, so the time is what has to be stable (water test: within 5 %
#   from 10 points on, while A still moved 95-111);
# - CURVE_FIT_MARGIN <= A - goal and A <= CURVE_FIT_MAX_C in every fit (no
#   curvature: the best A runs to the cap, no fit);
# - the remaining time is at least the straight line's (the line's time is
#   the floor: it only lengthens it), no stall (after one: only the curve
#   after its end), and no oven temperature given (Newton takes precedence).
# At most CURVE_FIT_POINTS points (evenly thinned) per fit: once a curve
# minute, three fits, a few thousand evaluations.
CURVE_FIT_MIN_MINUTES = 6
CURVE_FIT_STABLE = 3
CURVE_FIT_TOLERANCE = 0.2
CURVE_FIT_MARGIN = 1.0
CURVE_FIT_MAX_C = 300.0
CURVE_FIT_POINTS = 120
# Review 2026-11-22 (flicker, early swings, stall): the stability fits leave
# out the newest 0 / CURVE_FIT_GAP / 2 x CURVE_FIT_GAP minutes (fits a
# minute apart hardly differ); the fitted span at least CURVE_FIT_SPAN_TAU
# of tau; hysteresis: curve from the CURVE_FIT_ENTER-th passing minute in a
# row, kept until the guards fail CURVE_FIT_HOLD minutes in a row. After a
# stall only the curve after its end counts.
CURVE_FIT_GAP = 3
CURVE_FIT_SPAN_TAU = 0.15
CURVE_FIT_ENTER = 2
CURVE_FIT_HOLD = 3
# 0.5.0b5 (live water test 2026-11-22, goal 70, A drifting 79 -> 71 deg C):
# - the stability (fits agree) is needed to switch to the curve model, not
#   to stay on it: near the goal the time is so sensitive to A that the
#   fits never agree on it, and the method flickered line <-> curve;
# - the goal near the asymptote: the time's sensitivity to A, the relative
#   change of the time to the goal when A is lower by its error (how much
#   the fits disagree, see CURVE_SPREAD_MINUTES; asymptote_sensitivity).
#   From CURVE_UNREACHABLE_ENTER (the time changes by a third) the state is
#   ``unreachable``; back below CURVE_UNREACHABLE_LEAVE (heat turned up: A
#   clearly above the goal). Entered also from the line when the three fits
#   agree on A within CURVE_NEAR_SPREAD deg C. A at or below the goal:
#   always ``unreachable`` (reason ``level``).
CURVE_UNREACHABLE_ENTER = 0.33
CURVE_UNREACHABLE_LEAVE = 0.15
CURVE_NEAR_SPREAD = 1.5
# 0.5.0b5 review: the A error the sensitivity is taken for is how much the
# fits actually disagree - the median spread of the last
# CURVE_SPREAD_MINUTES curve minutes (the median: reading noise makes
# single minutes disagree), at least CURVE_SPREAD_FLOOR deg C (a
# fixed 0.5 made a steady sous-vide bath 0.5-1 deg C above the goal
# "unreachable" while the water test, with A sinking 79 -> 71 deg C and the
# fits 1-2 deg C apart, still ends in it).
CURVE_SPREAD_MINUTES = 10
CURVE_SPREAD_FLOOR = 0.1
# ``unreachable`` only once the fit covers CURVE_UNREACHABLE_SPAN_TAU time
# constants: before, A is uncertain for every cook (a sous-vide bath was
# "unreachable" from minute 18); the line shows meanwhile.
CURVE_UNREACHABLE_SPAN_TAU = 1.0
# Once on the model: a new fit whose A jumps by more than CURVE_A_JUMP deg C
# against the model is taken only from the CURVE_FIT_HOLD-th such minute in
# a row (a pulled probe distorts a fit at once; heat turned up moves A for
# good); while a drop of the readings is open, the model is kept as it is.
CURVE_A_JUMP = 3.0
CURVE_LINE_FLOOR_MAX = 1.5
# Curve minutes left out of the model after a pull: up to its return near
# the level before it plus this (rebound: 5 time constants of a re-seated
# probe, 40-60 s).
PULL_CURVE_SETTLE = 300.0
# Reasons of ETA_UNREACHABLE (attribute ``reason``).
REASON_LEVEL = "level"  # A at or below the goal
REASON_LATE = "late"  # A above it, the time too uncertain
CURVE_FIT_GRID = 48
CURVE_FIT_STEPS = 40

# Newton's law of heating (oven temperature known) is the estimate from the
# rise on (see estimate).

# Per-minute curve of the whole cook: (seconds since the start, mean deg C).
CURVE_INTERVAL = 60
CURVE_MAX_POINTS = 1440  # 24 h; older points are dropped beyond that

# Forecast curve (cook_eta attribute ``forecast``) while there is an
# estimate: FORECAST_SEGMENTS + 1 points from the newest curve point to the
# finish. Anchored on the per-minute curve and the minute-rounded finish, so
# it changes at most once a minute (every change is a state write).
FORECAST_SEGMENTS = 12

# Stall (evaporative cooling plateau of large cuts), by food key. The first
# eight are the app's large foods under their new keys (brisket, pork
# shoulder, BBQ ribs, roast, ribs, fresh ham, turkey, custom); the rest are the
# long-cooked roasts of the list that the app only knew as "roast" or custom.
LARGE_FOODS = frozenset(
    {
        "brisket",
        "pulled_pork",
        "spareribs",
        "roast_beef",
        "ribs",
        "fresh_ham",
        "turkey_whole",
        "custom",
        "pulled_beef",
        "beef_pot_roast",
        "pork_roast",
        "crackling_roast",
        "pork_belly",
    }
)
# Rates for the stall: least-squares slope over this many seconds of the
# curve, with at least STALL_RATE_MIN_SPAN seconds covered (a full window,
# one missed minute tolerated).
STALL_RATE_WINDOW = 600.0
STALL_RATE_MIN_SPAN = STALL_RATE_WINDOW - CURVE_INTERVAL
STALL_TEMP_MIN = 60.0
STALL_TEMP_MAX = 85.0
# The goal must be at least this far above the temperature (keeps
# sous-vide and other cooks close to their goal out).
STALL_MIN_GOAL_GAP = 5.0
# The cook must have risen at least this fast (deg C per minute) before.
STALL_MIN_PEAK_RATE = 0.1
# Enter below this fraction of the peak rate.
STALL_ENTER_FRACTION = 1 / 3
# Plateau: the current rate must also be below this (deg C per minute) ...
STALL_PLATEAU_RATE = 0.05
# ... and at or above this to enter; below it the probe falls (pulled,
# resting).
STALL_MIN_RATE = -0.01
# While the stall is being confirmed (it entered), a short slight dip of the
# plateau is no reason to start over: the pork shoulder's 10-minute rate
# was down to -0.055 for 5 minutes. Entering stays as strict as before (a
# window in a slow fall never enters, see the cooling probe).
STALL_CONFIRM_MIN_RATE = -0.07
# ... but only as a dip: a minute below STALL_MIN_RATE counts only at
# STALL_DIP_RATE or lower (a slow cooling hovers between the two, noise
# included, and is no dip) or right after such a minute (leaving the dip).
STALL_DIP_RATE = -0.025
# ... and at most this many such minutes per confirmation (a longer one is a
# slow cooling): the count then starts over.
STALL_TOLERATED_MAX = 8
# ... and after a dip the stall starts only at this rate or higher ...
STALL_RECOVERED_RATE = 0.0
# ... and only when the last STALL_RECOVERY_WINDOW seconds of the curve
# are flat too (at most this rate, deg C per minute): a fall that turns into
# a steady re-rise passes the plateau band on its way up and is no plateau.
STALL_RECOVERY_MAX_RATE = 0.04
STALL_RECOVERY_WINDOW = 240.0
# ... and the newest point within this many deg C of the maximum (a cooling
# probe is no stall). The maximum counts from the last drop of more than
# STALL_MAX_DROP (probe re-seated) or from the rise, whichever is later.
STALL_MAX_GAP = 1.0
# The condition must hold on this many consecutive curve points (minutes)
# before the stall shows and its event fires.
STALL_CONFIRM = 10
# Leave the stall at a rate of at least this (deg C per minute) ...
STALL_EXIT_RATE = 0.1
# ... or more than this many deg C below the maximum (as STALL_MAX_GAP).
STALL_EXIT_GAP = 1.5
# Oven temperature known: entering needs a current rate below this fraction
# of the rate Newton's law expects at the current temperature; at or above
# STALL_NEWTON_EXIT_FRACTION of it the stall ends.
STALL_NEWTON_FRACTION = 0.5
STALL_NEWTON_EXIT_FRACTION = 0.7
# A drop of more than this (deg C) between two curve points in the window
# is a probe pulled or re-seated, not a stall. Windows with such a drop and
# the STALL_RATE_WINDOW seconds after it (rebound) do not count for the
# peak rate either.
STALL_MAX_DROP = 2.5

# Cook history (second store): finished cooks for later learning.
HISTORY_MIN_POINTS = 5  # fewer curve points: accidental start, not stored
HISTORY_MAX_COOKS = 200
# A record is a complete cook (usable for learning) when it reached its
# goal and lasted at least this many seconds.
COMPLETE_MIN_DURATION = 600
# Complete cooks of one food needed before the ETA could learn from the
# history. Placeholder: learning is not implemented, nothing uses it yet.
LEARN_MIN_COOKS = 5


@dataclass(frozen=True)
class CookSession:
    """A running cook; survives disconnects and restarts."""

    started: datetime
    mode: int
    # Upper target / lower limit in deg C as acked by the device.
    target: float | None
    low: float | None
    # Probe temperature at the start (None until the first reading).
    start_temperature: float | None = None
    food_index: int | None = None
    doneness_index: int | None = None
    # Food and doneness of the integration's list (start_cook with ``food``):
    # the device only gets custom (food_index 26). None: read from the
    # device's food_index / doneness_index (session_food, session_doneness).
    food_key: str | None = None
    doneness_key: str | None = None
    # Pre-alarm in deg C (0 = off), None if unknown.
    pre_alarm: int | None = None
    # Oven (chamber) temperature in deg C given by the user, None if unknown.
    oven_temperature: float | None = None
    # First reading at or above the goal (ETA state ``done`` from then on).
    reached_at: datetime | None = None

    def as_dict(self) -> dict[str, Any]:
        """JSON-safe form (storage, websocket)."""
        data = asdict(self)
        data["started"] = self.started.isoformat()
        data["reached_at"] = (
            None if self.reached_at is None else self.reached_at.isoformat()
        )
        return data

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> CookSession | None:
        """Inverse of as_dict; None for unusable data."""
        try:
            started = dt_util.parse_datetime(data["started"])
            if started is None:
                return None
            return cls(
                started=started,
                mode=int(data["mode"]),
                target=_opt_float(data.get("target")),
                low=_opt_float(data.get("low")),
                start_temperature=_opt_float(data.get("start_temperature")),
                food_index=normalize_food_index(_opt_int(data.get("food_index"))),
                doneness_index=_opt_int(data.get("doneness_index")),
                food_key=_opt_str(data.get("food_key")),
                doneness_key=_opt_str(data.get("doneness_key")),
                pre_alarm=_opt_int(data.get("pre_alarm")),
                oven_temperature=_opt_float(data.get("oven_temperature")),
                reached_at=_opt_datetime(data.get("reached_at")),
            )
        except (KeyError, TypeError, ValueError):
            return None

    def with_(self, **changes: Any) -> CookSession:
        """Copy with changes."""
        return replace(self, **changes)


def _opt_float(value: Any) -> float | None:
    return None if value is None else float(value)


def _opt_int(value: Any) -> int | None:
    return None if value is None else int(value)


def _opt_str(value: Any) -> str | None:
    return value if isinstance(value, str) else None


def session_food(session: CookSession) -> str | None:
    """Food key of the session: the integration's own pick, else the key of
    the new list for the app's food the device reported (the old index maps
    to its successor; ribs and shellfish keep their old key)."""
    if session.food_key is not None and (key := migrate_food_key(session.food_key)):
        return key
    return food_key_from_index(session.food_index)


def session_doneness(session: CookSession) -> str | None:
    """Doneness key of the session. Own pick: the stored level. Device
    report: the app's doneness, only for foods where the app has a choice
    (blue rare and medium well stay readable)."""
    if session.food_key is not None:
        return session.doneness_key if session.doneness_key in DONENESS_KEYS else None
    index = session.food_index
    if (
        index is None
        or session.doneness_index is None
        or not 0 <= session.doneness_index < len(DONENESS_KEYS)
        or not has_doneness_choice(index)
    ):
        return None
    return DONENESS_KEYS[session.doneness_index]


def _opt_datetime(value: Any) -> datetime | None:
    """Stored ISO time; None for a missing or unusable value."""
    if not isinstance(value, str):
        return None
    try:
        return dt_util.parse_datetime(value)
    except ValueError:
        return None


def goal(session: CookSession) -> float | None:
    """Temperature the cook runs towards.

    Target mode: the target. Range mode: the lower bound (the food is
    ready once it is inside the range). Lower-limit-only mode: none.
    """
    if session.mode == MODE_RANGE:
        return session.low
    if session.mode == MODE_HIGH:
        return session.target
    return None


def progress(session: CookSession | None, temperature: float | None) -> float | None:
    """Percent from the start temperature to the goal, clamped to 0-100."""
    if session is None or temperature is None or session.mode == MODE_LOW:
        return None
    end = goal(session)
    start = session.start_temperature
    if end is None or start is None:
        return None
    if end <= start:
        # Started at or above the goal: done once the goal is reached.
        return 100.0 if temperature >= end else 0.0
    value = (temperature - start) / (end - start) * 100
    return round(min(100.0, max(0.0, value)), 1)


def _slope(
    points: Sequence[tuple[float, float]],
    window: float,
    min_span: float,
    min_points: int = ETA_MIN_POINTS,
) -> float | None:
    """Least-squares slope (deg C per second) over the last ``window`` seconds.

    ``points``: (seconds, deg C), oldest first; the window is counted from
    the newest point. None with fewer than ``min_points`` points or less
    than ``min_span`` seconds between the first and the newest point.
    """
    if not points:
        return None
    newest = points[-1][0]
    window_points = [(t, v) for t, v in points if t >= newest - window]
    if len(window_points) < min_points or newest - window_points[0][0] < min_span:
        return None
    n = len(window_points)
    mean_t = sum(t for t, _ in window_points) / n
    mean_v = sum(v for _, v in window_points) / n
    var = sum((t - mean_t) ** 2 for t, _ in window_points)
    if var == 0:
        return None
    cov = sum((t - mean_t) * (v - mean_v) for t, v in window_points)
    return cov / var


def rise_rate(
    readings: Sequence[tuple[float, float]], since: float | None = None
) -> float | None:
    """Slope (deg C per second) of the readings in the ETA window.

    ``readings``: (unix seconds, deg C), oldest first. Ordinary least
    squares over the readings of the last ETA_WINDOW seconds (counted
    from the newest one); None with less than ETA_MIN_SPAN seconds or
    ETA_MIN_POINTS readings. Readings up to ETA_DROP_SETTLE seconds after
    the end of the last drop (drop_end) do not count, and after a drop the
    remaining readings must span a full ETA_WINDOW. Readings before
    ``since`` (the end of the probe's settling after the rise, see
    rate_start) do not count either: a step while the probe settles
    (22 -> 35 deg C in the first minute, then its tail) is no rate, and
    ETA_MIN_SPAN / ETA_MIN_POINTS count from there.
    """
    end = drop_end(readings)
    if end is not None:
        readings = [(t, v) for t, v in readings if t >= end + ETA_DROP_SETTLE]
        # After a drop: a full window of settled readings (the rebound's
        # tail would make the first short windows too steep).
        if not readings or readings[-1][0] - readings[0][0] < ETA_WINDOW:
            return None
    if since is not None:
        readings = [(t, v) for t, v in readings if t >= since]
    return _slope(readings, ETA_WINDOW, ETA_MIN_SPAN)


def drop_end(readings: Sequence[tuple[float, float]]) -> float | None:
    """Time of the end of the last drop in the readings (see last_drop)."""
    drop = last_drop(readings)
    return None if drop is None else drop[1]


class Drop(NamedTuple):
    """A drop of the readings (see drops)."""

    start: float  # time of the highest reading before it
    low: float  # time of its lowest reading
    # The probe was pulled (or re-seated); False: still open (the readings
    # are below the level before it), also counted as a pull until decided.
    pull: bool
    # Time the readings were back near the level before it (None: not yet).
    back: float | None


def drops(readings: Sequence[tuple[float, float]]) -> list[Drop]:
    """Drops of the readings that are or may be a pulled probe.

    A drop starts when a reading is more than STALL_MAX_DROP below the
    highest one before it; its low is the lowest reading until the probe
    rises by more than STALL_MAX_DROP again (re-seated) or the readings are
    back within STALL_MAX_DROP of the level before it. It is a pull when it
    went deeper than ETA_PULL_DROP or rebounded (within PULL_REBOUND_S of
    the low back by PULL_REBOUND_FRACTION of its depth); a shallow, slow dip that comes back without
    a rebound (stove turned down, a live water test: 3.3 deg C, back in
    about a minute) is none and not listed. One still below the level is
    listed as open (``pull`` False, ``back`` None). The search for a later
    drop starts again at the low.
    """
    found: list[Drop] = []
    high, high_index = -math.inf, 0
    index, count = 0, len(readings)
    while index < count:
        v = readings[index][1]
        if v >= high - STALL_MAX_DROP:
            if v >= high:
                high, high_index = v, index
            index += 1
            continue
        level = high
        low_index, low = index, v
        back: float | None = None
        index += 1
        while index < count:
            t, v = readings[index]
            if v > low + STALL_MAX_DROP or v >= level - STALL_MAX_DROP:
                back = t
                break
            if v <= low:
                low_index, low = index, v
            index += 1
        deep = level - low > ETA_PULL_DROP
        start, low_t = readings[high_index][0], readings[low_index][0]
        # Rebound: within PULL_REBOUND_S of the low the readings recover
        # PULL_REBOUND_FRACTION of the depth (a re-seated probe: time
        # constant 40-60 s; the stove turned down: 28 %).
        soon = [
            readings[k][1]
            for k in range(low_index + 1, count)
            if readings[k][0] <= low_t + PULL_REBOUND_S
        ]
        rebound = bool(soon) and max(soon) - low >= PULL_REBOUND_FRACTION * (
            level - low
        )
        if back is None:
            found.append(Drop(start, low_t, deep, None))
        elif deep or rebound or back - low_t > PULL_BACK_S:
            # Deep, rebounded, or below the level for long (moved, or out of
            # the food in warm air): a pull.
            found.append(Drop(start, low_t, True, back))
        # Start again at the low (re-seated: its rebound).
        high, high_index = low, low_index
        index = low_index + 1
    return found


def last_drop(
    readings: Sequence[tuple[float, float]],
) -> tuple[float, float] | None:
    """(start, end) times of the last drop in the readings that is or may be
    a pull (see drops), None without one. Its end is its lowest reading."""
    found = drops(readings)
    return None if not found else (found[-1].start, found[-1].low)


def curve_rate(curve: Sequence[tuple[float, float]]) -> float | None:
    """Current 10-minute slope (deg C per second) of the per-minute curve."""
    return _slope(curve, STALL_RATE_WINDOW, STALL_RATE_MIN_SPAN)


class Peak(NamedTuple):
    """Highest 10-minute rate of a cook."""

    rate: float  # deg C per second
    temperature: float  # mean deg C of the curve points in its window


def rise_threshold(start_temperature: float, low: float) -> float:
    """Temperature at which the probe has risen (ETA_MIN_RISE).

    Counted from the start temperature or from the lowest value of the cook
    so far, whichever is higher: a probe that cooled down while being put
    into the cold food has not risen by then. Applied to the per-minute
    curve only (rise_index), live and after a restart alike.
    """
    return max(start_temperature, low) + ETA_MIN_RISE


def rise_index(
    curve: Sequence[tuple[float, float]], start_temperature: float | None
) -> int | None:
    """Index of the first curve point (minute mean) at or above
    rise_threshold, the lowest value counted over the curve points up to
    it. None without a start temperature or before the rise.
    """
    if start_temperature is None:
        return None
    low = math.inf
    for index, (_, celsius) in enumerate(curve):
        low = min(low, celsius)
        if celsius >= rise_threshold(start_temperature, low):
            return index
    return None


def settled_index(
    curve: Sequence[tuple[float, float]],
    start_temperature: float | None,
    tolerance: float | None = None,
) -> int | None:
    """Index of the curve point whose minute ends the probe's settling
    after the rise; None before.

    The increase (deg C per minute, divided by the time between the curve
    points) has stopped shrinking and is no step: in SETTLE_CHECKS minutes
    in a row each increase lies between SETTLE_RATIO and SETTLE_STEP times
    the one before it (``tolerance``: deg C per minute either way; None:
    SETTLE_ROUNDING for a curve rounded to 0.1 deg C as stored, where a
    0.15 deg C/min rise reads 0.1 / 0.2 / 0.1, else 0). A non-positive earlier increase counts as
    stopped only from the rise minute on (a probe falling after the rise:
    harmless, a negative rate gives no estimate); before the rise it is a
    flat start, and the jump after it a step. A step's tail shrinks to
    e^(-60/tau) = 0.22-0.37 a minute (tau 40-60 s), a steady rise keeps
    its increase (real minutes usually scatter up to 30-40 %). Needs three
    points before it; at the latest SETTLE_MAX_MINUTES (time) after the
    rise.
    """
    first = rise_index(curve, start_temperature)
    if first is None:
        return None
    if tolerance is None:
        rounded = all(abs(v * 10 - round(v * 10)) < 1e-6 for _, v in curve)
        tolerance = SETTLE_ROUNDING if rounded else 0.0

    def increase(k: int) -> float:
        (t0, v0), (t1, v1) = curve[k - 1], curve[k]
        return (v1 - v0) * CURVE_INTERVAL / max(t1 - t0, CURVE_INTERVAL)

    def stopped(k: int) -> bool:
        now, before = increase(k), increase(k - 1)
        if before <= 0:
            return k - 1 >= first
        return (
            SETTLE_RATIO * before - tolerance <= now <= SETTLE_STEP * before + tolerance
        )

    def level(k: int) -> bool:
        # The last SETTLE_CHECKS + 1 increases at a level: the smallest at
        # least SETTLE_LEVEL of the largest (a slow tail, tau 70-100 s,
        # passes the neighbour ratios but not this); a non-positive one is
        # no rising tail.
        incs = [increase(k - back) for back in range(SETTLE_CHECKS + 1)]
        return min(incs) <= 0 or min(incs) >= SETTLE_LEVEL * max(incs) - tolerance

    for k in range(max(first, SETTLE_CHECKS + 1), len(curve)):
        if curve[k][0] - curve[first][0] >= SETTLE_MAX_MINUTES * CURVE_INTERVAL:
            return k
        if all(stopped(k - back) for back in range(SETTLE_CHECKS)) and level(k):
            return k
    return None


def steady_rise(points: Sequence[tuple[float, float]], partial: bool = False) -> bool:
    """True when ``points`` (time, deg C: the start, the minute means and the
    current partial minute, each at its mean time) rise without a step.

    A step (probe put into hot food) is followed by a tail whose increase
    shrinks (to 0.22-0.37 a minute at tau 40-60 s, slower for a bigger
    tau); a lag (cold food, the heat only arriving) accelerates into a
    steady rise. With the increases per minute of time between the points:
    the top is the first increase at STEADY_TOP of the largest; at least
    SETTLE_CHECKS increases follow it, and none of them (nor the top) is
    below STEADY_KEEP of the largest - measured against the largest, not
    the neighbour, so a slow tail cannot pass step by step. The newest
    SETTLE_CHECKS also lie between SETTLE_RATIO and SETTLE_STEP times the
    one before. Before the top anything goes (the lag). ``partial``: the
    last point is the current minute so far; it does not count for the
    largest (its mean time is off by a few seconds, which inflates it).
    """
    increases = [
        (v1 - v0) * CURVE_INTERVAL / (t1 - t0)
        for (t0, v0), (t1, v1) in itertools.pairwise(points)
        if t1 > t0
    ]
    if len(increases) <= SETTLE_CHECKS:
        return False
    largest = max(increases[:-1] if partial else increases)
    if largest <= 0:
        return False
    top = next(i for i, inc in enumerate(increases) if inc >= STEADY_TOP * largest)
    newest = increases[-SETTLE_CHECKS - 1 :]
    return (
        top <= len(increases) - SETTLE_CHECKS - 1
        and min(increases[top:]) >= STEADY_KEEP * largest
        and all(
            SETTLE_RATIO * a <= b <= SETTLE_STEP * a
            for a, b in itertools.pairwise(newest)
        )
    )


def rate_start(
    session: CookSession, curve: Sequence[tuple[float, float]]
) -> float | None:
    """Time (unix s) the ETA rate counts readings from: the end of the
    settling minute (settled_index), None before. A step at or after the
    rise and its settling tail never enter the fit."""
    index = settled_index(curve, session.start_temperature)
    if index is None:
        return None
    return session.started.timestamp() + curve[index][0] + CURVE_INTERVAL


def _first_from(
    curve: Sequence[tuple[float, float]], started: float, since: float
) -> int | None:
    """Index of the first curve point at or after ``since``."""
    return next(
        (i for i, (offset, _) in enumerate(curve) if started + offset >= since),
        None,
    )


def _drop_indices(curve: Sequence[tuple[float, float]]) -> list[int]:
    """Indices of the points after a drop of more than STALL_MAX_DROP."""
    return [
        index + 1
        for index, (a, b) in enumerate(itertools.pairwise(curve))
        if a[1] - b[1] > STALL_MAX_DROP
    ]


def _drop_blocks(curve: Sequence[tuple[float, float]]) -> list[tuple[float, float]]:
    """Time spans (from, to) of drops of more than STALL_MAX_DROP between
    consecutive points, extended by STALL_RATE_WINDOW seconds (rebound)."""
    return [
        (curve[index - 1][0], curve[index][0] + STALL_RATE_WINDOW)
        for index in _drop_indices(curve)
    ]


def _touches_block(
    t_start: float, t_end: float, blocks: Sequence[tuple[float, float]]
) -> bool:
    return any(t_start <= to and t_end >= frm for frm, to in blocks)


def peak_rate(
    curve: Sequence[tuple[float, float]],
    start_temperature: float | None,
    first: int | None = None,
) -> Peak | None:
    """Highest 10-minute slope of the curve after the rise (see rise_index).

    Slides the STALL_RATE_WINDOW window over the curve (ending at each
    point); only windows that start at or after the first point
    ETA_MIN_RISE above the start count, so probe settling and insertion
    are ignored. Windows that touch a drop of more than STALL_MAX_DROP or
    the STALL_RATE_WINDOW seconds after it (probe pulled and re-seated,
    rebound) are skipped too. None while no window has enough data.
    ``first``: start index instead of the rise (the tracker passes the
    first point after the probe's settling, where the ETA rate starts).
    """
    if first is None:
        first = rise_index(curve, start_temperature)
    if first is None or first >= len(curve):
        return None
    part = curve[first:]
    blocks = _drop_blocks(part)
    peak: Peak | None = None
    start = 0
    for end in range(len(part)):
        t_end = part[end][0]
        while part[start][0] < t_end - STALL_RATE_WINDOW:
            start += 1
        window = part[start : end + 1]
        if _touches_block(window[0][0], t_end, blocks):
            continue
        rate = _slope(window, STALL_RATE_WINDOW, STALL_RATE_MIN_SPAN)
        if rate is not None and (peak is None or rate > peak.rate):
            peak = Peak(rate, sum(v for _, v in window) / len(window))
    return peak


def is_large_food(session: CookSession) -> bool:
    """True for foods that can stall (LARGE_FOODS, by food key)."""
    return session_food(session) in LARGE_FOODS


def _has_drop(curve: Sequence[tuple[float, float]]) -> bool:
    """A drop of more than STALL_MAX_DROP between consecutive points in the
    current 10-minute window (probe pulled or re-seated)."""
    newest = curve[-1][0]
    window = [v for t, v in curve if t >= newest - STALL_RATE_WINDOW]
    return any(a - b > STALL_MAX_DROP for a, b in itertools.pairwise(window))


def reference_max(
    curve: Sequence[tuple[float, float]], start_temperature: float | None
) -> float:
    """Highest curve point since the last drop of more than STALL_MAX_DROP
    (the point after it on) or since the rise (rise_index), whichever is
    later; the whole curve without either. For the stall's gap rules: a
    re-seated probe that reads a little lower is measured against its new
    level, not against the old maximum."""
    first = rise_index(curve, start_temperature) or 0
    drops = _drop_indices(curve)
    base = max(first, drops[-1] if drops else 0)
    return max(v for _, v in curve[base:])


def _newton_rate(
    session: CookSession, temperature: float, peak: Peak | None
) -> float | None:
    """Rate (deg C/s) Newton's law expects at ``temperature``:
    ``peak x (oven - T) / (oven - T_peak)``; None without an oven
    temperature above the peak's temperature."""
    oven = session.oven_temperature
    if peak is None or oven is None or oven <= peak.temperature:
        return None
    return peak.rate * (oven - temperature) / (oven - peak.temperature)


def stall_condition(
    session: CookSession,
    curve: Sequence[tuple[float, float]],
    peak: Peak | None,
    confirming: bool = False,
) -> bool:
    """True when the newest curve point looks like a stall.

    All of: a large food; STALL_TEMP_MIN <= T <= STALL_TEMP_MAX; the goal
    at least STALL_MIN_GOAL_GAP above T; T within STALL_MAX_GAP of the
    maximum (reference_max); a peak rate of at least STALL_MIN_PEAK_RATE
    deg C/min; a current 10-minute rate below STALL_ENTER_FRACTION of the
    peak, below STALL_PLATEAU_RATE and at or above STALL_MIN_RATE deg
    C/min (``confirming``, an earlier point met the condition:
    STALL_CONFIRM_MIN_RATE); with an oven temperature also below STALL_NEWTON_FRACTION of
    the Newton rate (_newton_rate); no drop of more than STALL_MAX_DROP in
    the window.
    """
    if not curve or peak is None or not is_large_food(session):
        return False
    temperature = curve[-1][1]
    end = goal(session)
    if (
        not STALL_TEMP_MIN <= temperature <= STALL_TEMP_MAX
        or end is None
        or end - temperature < STALL_MIN_GOAL_GAP
        or peak.rate * 60 < STALL_MIN_PEAK_RATE
        or temperature < reference_max(curve, session.start_temperature) - STALL_MAX_GAP
    ):
        return False
    current = curve_rate(curve)
    if current is None:
        return False
    if not (
        current < STALL_ENTER_FRACTION * peak.rate
        and current * 60 < STALL_PLATEAU_RATE
        and current * 60 >= (STALL_CONFIRM_MIN_RATE if confirming else STALL_MIN_RATE)
    ):
        return False
    expected = _newton_rate(session, temperature, peak)
    if expected is not None and not current < STALL_NEWTON_FRACTION * expected:
        return False
    return not _has_drop(curve)


def stall_exits(
    session: CookSession, curve: Sequence[tuple[float, float]], peak: Peak | None
) -> bool:
    """True when a stalled cook leaves the stall (hysteresis).

    Not a large food any more; the newest point outside STALL_TEMP_MIN to
    STALL_TEMP_MAX; more than STALL_EXIT_GAP below the maximum
    (reference_max; probe falling: pulled, resting); or the current
    10-minute rate at STALL_EXIT_RATE deg C/min or more, or (oven
    temperature known) at STALL_NEWTON_EXIT_FRACTION of the Newton rate or
    more. Without a current rate (gap in the curve) or while the current
    10-minute window touches a drop of more than STALL_MAX_DROP or its
    rebound (probe pulled and re-seated, see peak_rate) the stall holds.
    """
    newest, temperature = curve[-1]
    if _touches_block(newest - STALL_RATE_WINDOW, newest, _drop_blocks(curve)):
        return False
    if (
        not is_large_food(session)
        or not STALL_TEMP_MIN <= temperature <= STALL_TEMP_MAX
        or temperature
        < reference_max(curve, session.start_temperature) - STALL_EXIT_GAP
    ):
        return True
    current = curve_rate(curve)
    if current is None:
        return False
    if current * 60 >= STALL_EXIT_RATE:
        return True
    expected = _newton_rate(session, temperature, peak)
    return expected is not None and current >= STALL_NEWTON_EXIT_FRACTION * expected


class StallState(NamedTuple):
    """Stall flag and, while not stalled, how many consecutive curve points
    met stall_condition (confirmation). ``tolerated`` (dip minutes among
    them) and ``deep`` (the last point was a dip minute at STALL_DIP_RATE or
    lower) are stored with the count (a restart does not end the dip)."""

    stalled: bool = False
    count: int = 0
    tolerated: int = 0
    deep: bool = False

    @property
    def pending(self) -> bool:
        """Condition met, stall not yet confirmed (STALL_CONFIRM)."""
        return not self.stalled and self.count > 0


def update_stall(
    state: StallState,
    session: CookSession | None,
    curve: Sequence[tuple[float, float]],
    peak: Peak | None,
) -> StallState:
    """Stall state after a new curve point; reset without a session or curve.

    Stalled: stays until stall_exits. Otherwise counts the consecutive
    curve points that meet stall_condition (``peak``: of the curve up to
    this point). A point that meets only the tolerant condition (a dip, see
    STALL_CONFIRM_MIN_RATE) keeps the count, but only as a clear dip
    (STALL_DIP_RATE), as the one point before a dip or right after one, and
    at most STALL_TOLERATED_MAX times: a slow cooling, with or without
    noise, never stays a plateau. The stall starts on the STALL_CONFIRM-th
    point that also meets the strict entry condition; after a dip also at
    STALL_RECOVERED_RATE and with a flat last STALL_RECOVERY_WINDOW (one
    point later at the latest, else the count starts over).
    """
    if session is None or not curve:
        return StallState()
    if state.stalled:
        return StallState() if stall_exits(session, curve, peak) else state
    if not stall_condition(session, curve, peak, confirming=state.count > 0):
        return StallState()
    count = state.count + 1
    if stall_condition(session, curve, peak):
        if count < STALL_CONFIRM:
            return StallState(count=count, tolerated=state.tolerated)
        rate = curve_rate(curve)
        recent = _slope(
            curve, STALL_RECOVERY_WINDOW, STALL_RECOVERY_WINDOW - CURVE_INTERVAL
        )
        if state.tolerated == 0 or (
            rate is not None
            and rate * 60 >= STALL_RECOVERED_RATE
            and recent is not None
            and recent * 60 <= STALL_RECOVERY_MAX_RATE
        ):
            return StallState(stalled=True)
        # After a dip the rate must be back at the plateau (not still on the
        # way up from a fall): the tenth minute is waited out once, a second
        # one starts over (a confirmation is pending at most STALL_CONFIRM
        # minutes before the stall starts).
        if state.count >= STALL_CONFIRM:
            return StallState()
        return StallState(count=count, tolerated=state.tolerated)
    # Only the tolerant condition: a dip minute (the tenth minute is none).
    rate = curve_rate(curve)
    deep = rate is not None and rate * 60 <= STALL_DIP_RATE
    tolerated = state.tolerated + 1
    # The minute on the way into a dip (between the strict and the dip rate)
    # is tolerated once, provisionally: the next minute must be a dip minute.
    on_the_way_in = state.tolerated == 0 and not state.deep
    if (
        not (deep or state.deep or on_the_way_in)
        or tolerated > STALL_TOLERATED_MAX
        or count >= STALL_CONFIRM
    ):
        return StallState()
    return StallState(count=count, tolerated=tolerated, deep=deep)


def _log_line(
    points: Sequence[tuple[float, float]], asymptote: float
) -> tuple[float, float, float] | None:
    """For a fixed asymptote: least-squares line through ln(A - T) over t,
    then the squared error in deg C. (error, a, b) with ln(A - T) = a + b t,
    None unless the gap shrinks (b < 0)."""
    n = len(points)
    xs = [t for t, _ in points]
    ys = [math.log(asymptote - v) for _, v in points]
    mean_x = sum(xs) / n
    mean_y = sum(ys) / n
    sxx = sum((x - mean_x) ** 2 for x in xs)
    if sxx == 0:
        return None
    b = sum((x - mean_x) * (y - mean_y) for x, y in zip(xs, ys, strict=True)) / sxx
    if b >= 0:
        return None
    a = mean_y - b * mean_x
    error = sum(
        (v - (asymptote - math.exp(a + b * t))) ** 2
        for t, v in zip(xs, (v for _, v in points), strict=True)
    )
    return error, a, b


def fit_asymptote(
    points: Sequence[tuple[float, float]],
) -> tuple[float, float] | None:
    """Least-squares fit of T = A - (A - T0) * e^(-t / tau) with A free:
    (A deg C, tau seconds), None without a usable minimum.

    ``points``: (seconds, deg C), oldest first. For each A the rest is a
    straight line through ln(A - T) (_log_line); A is searched on a grid
    from just above the highest point to CURVE_FIT_MAX_C (denser near the
    data), then refined by golden-section search between the grid
    neighbours of the best one. A best A at the cap means no curvature
    (a straight line): None.
    """
    if len(points) < 3:
        return None
    if len(points) > CURVE_FIT_POINTS:
        step = (len(points) - 1) / (CURVE_FIT_POINTS - 1)
        points = [points[round(i * step)] for i in range(CURVE_FIT_POINTS)]
    t0 = points[0][0]
    points = [(t - t0, v) for t, v in points]
    low = max(v for _, v in points) + 0.05
    if low >= CURVE_FIT_MAX_C:
        return None

    def error(asymptote: float) -> float:
        result = _log_line(points, asymptote)
        return math.inf if result is None else result[0]

    span = CURVE_FIT_MAX_C - low
    grid = [low + span * (i / (CURVE_FIT_GRID - 1)) ** 3 for i in range(CURVE_FIT_GRID)]
    errors = [error(a) for a in grid]
    best = min(range(CURVE_FIT_GRID), key=errors.__getitem__)
    if best == CURVE_FIT_GRID - 1 or not math.isfinite(errors[best]):
        return None
    lo, hi = grid[max(best - 1, 0)], grid[best + 1]
    ratio = (math.sqrt(5) - 1) / 2
    x1, x2 = hi - ratio * (hi - lo), lo + ratio * (hi - lo)
    e1, e2 = error(x1), error(x2)
    for _ in range(CURVE_FIT_STEPS):
        if e1 < e2:
            hi, x2, e2 = x2, x1, e1
            x1 = hi - ratio * (hi - lo)
            e1 = error(x1)
        else:
            lo, x1, e1 = x1, x2, e2
            x2 = lo + ratio * (hi - lo)
            e2 = error(x2)
    asymptote = (lo + hi) / 2
    result = _log_line(points, asymptote)
    if result is None:
        return None
    return asymptote, -1 / result[2]


class CurveFit(NamedTuple):
    """Result of curve_model: the newest fit and how the fits agree."""

    asymptote: float
    tau: float
    # The fits agree on the time to the goal (CURVE_FIT_TOLERANCE), and A
    # is far enough above it for a time (CURVE_FIT_MARGIN).
    stable: bool
    # Largest minus smallest A of the fits (deg C).
    spread: float
    # Newest curve point (deg C).
    newest: float
    # Time the fitted curve covers (s).
    span: float = 0.0
    # The newest fit's A is the highest of the fits (heat turned up: the
    # disagreement is on the faster side).
    rising: bool = False


def asymptote_sensitivity(
    asymptote: float, temperature: float, end: float, error: float = 0.5
) -> float:
    """Relative change of the time from ``temperature`` to ``end`` when the
    asymptote is ``error`` deg C lower (Newton: time = tau x
    ln((A - T) / (A - goal)), tau the same); inf when it would not reach
    the goal then."""
    lower = asymptote - error
    if asymptote <= end or lower <= end or temperature >= end:
        return math.inf
    now = math.log((asymptote - temperature) / (asymptote - end))
    less = math.log((lower - temperature) / (lower - end))
    return (less - now) / now if now > 0 else math.inf


def curve_model(
    session: CookSession,
    curve: Sequence[tuple[float, float]],
    first: int | None,
    exclude: Sequence[tuple[float, float]] = (),
) -> CurveFit | None:
    """The curve model's newest fit when the fits exist and are plausible
    (see CURVE_FIT_MIN_MINUTES), else None; ``stable`` tells whether they
    agree on the time (needed to switch to the model). ``curve``: the per-minute curve
    (unrounded means where known); ``first``: its first point after the
    settling. Points in a drop of more than STALL_MAX_DROP and its rebound
    are left out. None with an oven temperature (Newton takes precedence)
    or without a goal. ``exclude``: further spans (curve offsets) left
    out, the pulls found on the readings (a 20 s dip vanishes in the minute
    means but distorts them)."""
    end = goal(session)
    if first is None or end is None or session.oven_temperature is not None:
        return None
    part = [
        p
        for p in curve[first:]
        if not any(a - CURVE_INTERVAL < p[0] <= b for a, b in exclude)
    ]
    # A pulled / re-seated probe: the drop up to the curve's return to its
    # level before it (and a minute of rebound) is left out; the core curve
    # goes on underneath.
    blocks = _dropout_blocks(part)
    part = [p for p in part if not any(a < p[0] <= b for a, b in blocks)]
    gaps = [CURVE_FIT_GAP * back for back in range(CURVE_FIT_STABLE)]
    if len(part) < CURVE_FIT_MIN_MINUTES + gaps[-1]:
        return None
    fits = []
    for gap in gaps:
        fit = fit_asymptote(part[: len(part) - gap])
        if fit is None:
            return None
        fits.append(fit)
    asymptote, tau = fits[0]
    newest = part[-1][1]
    if (
        any(a <= newest or a > CURVE_FIT_MAX_C for a, _ in fits)
        or newest >= end
        # Too short a span for the time constant: A is still a guess.
        or part[-1][0] - part[0][0] < CURVE_FIT_SPAN_TAU * tau
    ):
        return None
    asymptotes = [a for a, _ in fits]
    # Stable: the fits agree on what matters, the time from the newest
    # point to the goal (a higher A with a longer tau can give the same).
    # (0.5.0b5 review: no margin above the goal any more - a bath 0.5 deg C
    # above it has a real, stable time; how meaningful it is, is the
    # sensitivity's question.)
    stable = all(a > end for a in asymptotes)
    if stable:
        times = [t * math.log((a - newest) / (a - end)) for a, t in fits]
        stable = max(times) - min(times) <= CURVE_FIT_TOLERANCE * min(times)
    return CurveFit(
        asymptote,
        tau,
        stable,
        max(asymptotes) - min(asymptotes),
        newest,
        part[-1][0] - part[0][0],
        asymptote >= max(asymptotes),
    )


def _dropout_blocks(
    curve: Sequence[tuple[float, float]],
) -> list[tuple[float, float]]:
    """Time spans (from, to) of drops of more than STALL_MAX_DROP between
    consecutive points, up to the first point back at the level before the
    drop plus CURVE_INTERVAL (rebound); to the end if it never comes back.
    For the curve model: a probe out of the food for longer than any fixed
    window does not reach the fit."""
    blocks = []
    for index in _drop_indices(curve):
        before = curve[index - 1]
        back = next(
            (t for t, v in curve[index:] if v >= before[1]),
            math.inf,
        )
        blocks.append((before[0], back + CURVE_INTERVAL))
    return blocks


def eta_state(
    session: CookSession | None,
    readings: Sequence[tuple[float, float]],
    *,
    stalled: bool = False,
    stale: bool = False,
    risen: bool | None = None,
    pending: bool = False,
    since: float | None = None,
    model: tuple[float, float] | None = None,
    unreachable: bool = False,
) -> tuple[str, datetime | None, str | None] | None:
    """ETA state, estimated finish and method from the current data alone
    (without the held estimate, see with_hold).

    None without a session or goal (lower-limit-only mode). Otherwise:

    - ``done``: the goal was reached once (``reached_at``, sticky even if
      the temperature falls again) or the newest reading is at or above it;
    - ``stall``: the cook is in the stall (no number);
    - ``unreachable`` (method ``curve``): ``unreachable`` with a curve
      model, its asymptote too near the goal for a time (decided by the
      caller, see CURVE_UNREACHABLE_ENTER);
    - ``estimating``: no readings; ``stale`` (probe in the station or the
      newest reading older than ETA_STALE_AFTER, decided by the caller);
      ``pending`` (a stall being confirmed); not ``risen`` (ETA_MIN_RISE,
      decided by the caller on the curve; None: the newest reading against
      the start temperature, for callers without a curve); no rate
      (rise_rate: too few readings, or a drop being settled); a rate of 0
      or less; or a result that is not finite or more than
      ETA_MAX_REMAINING away;
    - ``estimate``: a finish time with method ``newton`` (the oven
      temperature above the goal: from the rise on, no wait for the
      inflection), ``curve`` (``model``: the fitted asymptote and time
      constant of curve_model, no oven temperature; at least the straight
      line's time) or ``line`` (straight line at the current rate).

    The finish counts from the newest reading (not the fitted line, which
    lags by half the window) and is rounded to the full minute so the
    state does not change with every reading. Rates in deg C per second.
    """
    if session is None or (end := goal(session)) is None:
        return None
    if session.reached_at is not None:
        return ETA_DONE, None, None
    if readings and readings[-1][1] >= end:
        return ETA_DONE, None, None
    if stalled:
        return ETA_STALL, None, None
    if not readings or stale or pending:
        return ETA_ESTIMATING, None, None
    t_last, v_last = readings[-1]
    start = session.start_temperature
    if risen is None:
        risen = start is not None and v_last - start >= ETA_MIN_RISE
    if not risen:
        return ETA_ESTIMATING, None, None
    if unreachable and model is not None and session.oven_temperature is None:
        # The curve model's asymptote near or below the goal (see
        # CURVE_UNREACHABLE_ENTER): no time to it.
        return ETA_UNREACHABLE, None, METHOD_CURVE
    rate = rise_rate(readings, since)
    if rate is None or rate <= 0:
        return ETA_ESTIMATING, None, None
    oven = session.oven_temperature
    if oven is not None and oven > end:
        method = METHOD_NEWTON
        remaining = newton_remaining(v_last, end, oven, rate)
    else:
        method = METHOD_LINE
        remaining = (end - v_last) / rate
        if model is not None and oven is None:
            asymptote, tau = model
            if asymptote > end and v_last < end:
                curve = tau * math.log((asymptote - v_last) / (asymptote - end))
                # Only ever lengthens the straight line's time: the model in
                # charge, with the line's time as the floor (no flip to
                # line where the two meet near the end) - up to
                # CURVE_LINE_FLOOR_MAX times the model's own: a line far
                # later than the model is a collapsing rate (a probe pulled
                # into the air before the drop is recognised: +7 h), not a
                # slower cook (that shows in the model, see unreachable).
                # No floor while the readings fall (the last minute's high
                # more than half a drop above the newest: maybe a pull the
                # drop check has not seen yet).
                recent = max(v for t, v in readings if t >= t_last - CURVE_INTERVAL)
                if math.isfinite(curve):
                    floor = min(remaining, CURVE_LINE_FLOOR_MAX * curve)
                    if recent - v_last > STALL_MAX_DROP / 2:
                        floor = curve
                    method, remaining = METHOD_CURVE, max(curve, floor)
    if (
        remaining is None
        or not math.isfinite(remaining)
        or not 0 < remaining <= ETA_MAX_REMAINING
    ):
        return ETA_ESTIMATING, None, None
    eta = t_last + remaining
    finish = round(eta / 60) * 60
    if finish <= t_last:
        finish = math.ceil(eta / 60) * 60  # never at or before now
    return ETA_ESTIMATE, dt_util.utc_from_timestamp(finish), method


def forecast_points(
    method: str,
    anchor: tuple[float, float],
    finish: float,
    end: float,
    oven: float | None = None,
) -> list[list[float]] | None:
    """Forecast curve [[unix s, deg C], ...] from ``anchor`` to the goal
    ``end`` at ``finish`` (FORECAST_SEGMENTS + 1 points, evenly spaced).

    The shape is the model of the estimate: ``line`` a straight line,
    ``newton`` the exponential approach to the oven temperature
    T(t) = T_oven - (T_oven - T_0) * exp(-t / tau), with tau such that the
    curve reaches the goal at the finish (as newton_remaining computed it,
    up to the rounding of the finish to the minute). None if the anchor is
    not before the finish and below the goal, or for Newton without an oven
    temperature above the goal.
    """
    t0, v0 = anchor
    span = finish - t0
    if span <= 0 or v0 >= end:
        return None
    if method in (METHOD_NEWTON, METHOD_CURVE):
        if oven is None or oven <= end:
            return None
        tau = span / math.log((oven - v0) / (oven - end))

        def value(dt: float) -> float:
            return oven - (oven - v0) * math.exp(-dt / tau)

    else:

        def value(dt: float) -> float:
            return v0 + (end - v0) * dt / span

    points = [
        [
            round(t0 + span * i / FORECAST_SEGMENTS),
            round(value(span * i / FORECAST_SEGMENTS), 1),
        ]
        for i in range(FORECAST_SEGMENTS)
    ]
    points.append([round(finish), round(end, 1)])
    return points


class HeldEta(NamedTuple):
    """Last valid estimate: finish, method and the time of its reading."""

    finish: datetime
    method: str
    at: float  # unix seconds

    def as_dict(self) -> dict[str, Any]:
        """JSON-safe form (storage)."""
        return {"finish": self.finish.isoformat(), "method": self.method, "at": self.at}

    @classmethod
    def from_dict(cls, data: Any) -> HeldEta | None:
        """Inverse of as_dict; None for unusable data."""
        if not isinstance(data, dict):
            return None
        finish = _opt_datetime(data.get("finish"))
        method = data.get("method")
        try:
            at = float(data["at"])
        except (KeyError, TypeError, ValueError):
            return None
        if finish is None or method not in METHODS:
            return None
        return cls(finish, method, at)


def with_hold(
    state: tuple[str, datetime | None, str | None] | None,
    held: HeldEta | None,
    now: float,
    *,
    risen: bool,
    station: bool = False,
) -> tuple[str, datetime | None, str | None] | None:
    """``state`` (eta_state), or the held estimate in its place.

    An ``estimating`` state after the rise shows the last valid estimate
    (``held``) while it is at most ETA_HOLD seconds old, except with the
    probe in the station, and never once its finish is at or before now.
    ``done``, ``stall`` and a new estimate win.
    """
    if (
        state is None
        or state[0] != ETA_ESTIMATING
        or held is None
        or not risen
        or station
        or now - held.at > ETA_HOLD
        # Never a finish at or before now (0.5.0b5: it showed 0 min left).
        or held.finish.timestamp() <= now
    ):
        return state
    return ETA_ESTIMATE, held.finish, held.method


def newton_remaining(
    temperature: float, end: float, oven: float, rate: float
) -> float | None:
    """Seconds to the goal by Newton's law of heating.

    dT/dt = (T_oven - T) / tau; tau from the current rate,
    tau = (T_oven - T) / rate, remaining = tau * ln((T_oven - T) /
    (T_oven - T_goal)). None for non-positive or non-finite values.
    """
    gap = oven - temperature
    gap_goal = oven - end
    if rate <= 0 or gap <= 0 or gap_goal <= 0 or gap <= gap_goal:
        return None
    tau = gap / rate
    remaining = tau * math.log(gap / gap_goal)
    if not math.isfinite(remaining) or remaining <= 0:
        return None
    return remaining


def lowered_start(session: CookSession, celsius: float, risen: bool) -> float | None:
    """New (lower) start temperature for a reading, None to keep it.

    Any lower reading before the ETA_MIN_RISE rise (``risen``, see
    rise_threshold): the cook was started before the probe was in the cold
    food, however long that took.
    """
    start = session.start_temperature
    if risen or start is None or celsius >= start:
        return None
    return celsius


def add_curve_point(
    curve: list[tuple[int, float]], offset: int, celsius: float
) -> None:
    """Append a per-minute point (rounded to 0.1 deg C), keep the cap."""
    curve.append((offset, round(celsius, 1)))
    if len(curve) > CURVE_MAX_POINTS:
        del curve[: len(curve) - CURVE_MAX_POINTS]


def curve_from_data_float(data: Any) -> list[tuple[float, float]]:
    """Stored pairs ([[a, b], ...]) of floats; [] for unusable data."""
    if not isinstance(data, list):
        return []
    try:
        return [
            (float(p[0]), float(p[1]))
            for p in data
            if isinstance(p, (list, tuple)) and len(p) == 2
        ]
    except (TypeError, ValueError):
        return []


def curve_from_data(data: Any) -> list[tuple[int, float]]:
    """Stored curve ([[offset, deg C], ...]) -> list; [] for unusable data."""
    if not isinstance(data, list):
        return []
    curve: list[tuple[int, float]] = []
    try:
        for point in data:
            if not isinstance(point, (list, tuple)) or len(point) != 2:
                return []
            curve.append((int(point[0]), float(point[1])))
    except (TypeError, ValueError):
        return []
    return curve[-CURVE_MAX_POINTS:]


def history_record(
    session: CookSession,
    curve: Sequence[tuple[int, float]],
    *,
    ended: datetime,
    last_temperature: float | None,
    stall_seen: bool,
) -> dict[str, Any] | None:
    """Record of a finished cook; None with fewer than HISTORY_MIN_POINTS.

    ``ended``: time of the last reading. ``complete`` marks a real cook for
    later learning: goal reached and at least COMPLETE_MIN_DURATION long.
    """
    if len(curve) < HISTORY_MIN_POINTS:
        return None
    end = goal(session)
    highest = max(
        [v for _, v in curve]
        + ([last_temperature] if last_temperature is not None else [])
    )
    duration = round((ended - session.started).total_seconds())
    reached = session.reached_at
    reached_goal = reached is not None or (end is not None and highest >= end)
    return {
        "started": session.started.isoformat(),
        "ended": ended.isoformat(),
        "duration_s": duration,
        "time_to_goal_s": None
        if reached is None
        else round((reached - session.started).total_seconds()),
        "food": session_food(session),
        "doneness": session_doneness(session),
        "mode": session.mode,
        "target": session.target,
        "low": session.low,
        "oven_temperature": session.oven_temperature,
        "start_temperature": session.start_temperature,
        "reached_goal": reached_goal,
        "complete": reached_goal and duration >= COMPLETE_MIN_DURATION,
        "stall_seen": stall_seen,
        "curve": [[offset, celsius] for offset, celsius in curve],
    }


def append_history(
    history: list[dict[str, Any]], record: dict[str, Any]
) -> list[dict[str, Any]]:
    """History with the record appended, the oldest dropped beyond the cap.

    A record whose ``started`` is already in the history is skipped (the
    same cook ended twice).
    """
    started = record.get("started")
    if started is not None and any(c.get("started") == started for c in history):
        return history
    return [*history, record][-HISTORY_MAX_COOKS:]


class ReadingResult(NamedTuple):
    """What a reading changed (CookTracker.add_reading)."""

    # Session changes (start_temperature, reached_at) for the caller.
    changes: dict[str, Any]
    # A curve point was added (store the curve).
    point: bool = False
    # The stall flag changed / the stall was entered for the first time.
    stall_changed: bool = False
    stall_event: bool = False


class CookTracker:
    """Readings, curve, rise, stall and held ETA of one cook.

    No Home Assistant objects: the coordinator feeds it readings and
    stores ``as_store()``; tests and simulations drive it the same way.
    """

    def __init__(self) -> None:
        """Empty tracker (no cook)."""
        # Recent readings (unix s, deg C), the last ETA_READINGS_KEEP s.
        self.readings: deque[tuple[float, float]] = deque()
        # Per-minute curve (offset s, mean deg C) and the minute being
        # averaged: (minute number, sum, count).
        self.curve: list[tuple[int, float]] = []
        self.minute: tuple[int, float, int] | None = None
        self.peak: Peak | None = None
        self.stall = StallState()
        self.stall_seen = False
        self.rise_reached = False
        # Reading time of the rise (RISE_READINGS in a row at or above the
        # threshold), None before or when only known from the curve.
        self.rise_at: float | None = None
        self._rise_count = 0
        self._rise_first = 0.0
        # End of the probe's settling after the rise (rate_start): the ETA
        # rate counts readings from there, the peak rate curve points.
        self.rate_from: float | None = None
        # Unrounded minute means (offset -> deg C) of this run, for the
        # settling check and the curve model (the curve is rounded to
        # 0.1 deg C); stored only while the settling is pending.
        self._means: dict[int, float] = {}
        # Curve model (A, tau) of the newest curve minute (curve_model),
        # None while a guard fails; refitted with every curve point.
        self.model: tuple[float, float] | None = None
        self._model_passes = 0
        self._model_misses = 0
        # The goal near the model's asymptote (state unreachable) and why
        # (REASON_LEVEL / REASON_LATE).
        self.unreachable = False
        self.unreachable_reason = REASON_LATE
        self._spreads: deque[float] = deque(maxlen=CURVE_SPREAD_MINUTES)
        self._jumps = 0
        # Pulls found on the readings (start, end) in unix s, for the curve
        # model; an open drop holds the model.
        self.pulls: list[tuple[float, float]] = []
        self._drop_open = False
        # The finish shown is updated at most once a minute (eta): the
        # rate moves with every reading and the time wobbled.
        self._shown: tuple[Any, ...] | None = None
        # Curve offset where the (last) stall ended; the curve model fits
        # only the curve after it.
        self.stall_exit: int | None = None
        self.held: HeldEta | None = None
        # Recent estimates (the last ETA_WINDOW s), see add_reading.
        self._held_log: deque[HeldEta] = deque()
        # Raw estimates for the median (minute number, finish unix s, time
        # of the reading), at most one per minute, see smoothed_finish.
        self._smooth: deque[tuple[int, float, float]] = deque()
        self._smooth_method: str | None = None
        # The smoothed finish before a plateau (``finish_at_least``): the
        # earliest the cook can end while the core temperature stands still.
        self.at_least: datetime | None = None
        # The estimate held when the plateau candidate began (the one before
        # any dip estimate); ``_bound_on`` tells that one was taken.
        self._bound: HeldEta | None = None
        self._bound_on = False
        # Raw finish of the estimate shown (``raw_finish``), None without.
        self.raw_finish: datetime | None = None
        self.last_reading: tuple[float, float] | None = None

    @property
    def stalled(self) -> bool:
        """The cook is in a (confirmed) stall."""
        return self.stall.stalled

    def reset(self) -> None:
        """Forget everything (new cook or none)."""
        self.__init__()  # type: ignore[misc]

    def goal_changed(self, session: CookSession) -> None:
        """The goal or the oven temperature changed: estimates, median and
        the plateau's lower bound were for the old one; the curve model's
        guards depend on the goal: refit at once, not a minute later."""
        self.held = None
        self._held_log.clear()
        self._smooth.clear()
        self._smooth_method = None
        self.at_least = None
        self._bound, self._bound_on = None, False
        self.raw_finish = None
        self._shown = None
        self.refit(session)

    def smoothed_finish(
        self, now: float, raw: datetime | None = None
    ) -> datetime | None:
        """Median of the raw finishes of the last ETA_SMOOTH_MINUTES minutes
        (``now`` included), rounded to the full minute and never at or
        before ``now``. ``raw`` (the live estimate) counts as the entry of
        the current minute when that has none yet; None without any."""
        minute = int(now // 60)
        values = [
            f for m, f, _ in self._smooth if minute - ETA_SMOOTH_MINUTES < m <= minute
        ]
        if raw is not None and not any(m == minute for m, _, _ in self._smooth):
            values.append(raw.timestamp())
        if not values:
            return None
        finish = round(statistics.median(values) / 60) * 60
        if finish <= now:
            finish = (int(now // 60) + 1) * 60  # never at or before now
        return dt_util.utc_from_timestamp(finish)

    def _remember_raw(self, stamp: float, raw: datetime, method: str) -> None:
        """The first valid raw estimate of each wall-clock minute enters the
        median (a later one of the same minute does not). A change of the
        method (line -> newton -> curve) starts the median anew: the earlier
        estimates were made by another model (water test: the curve model's
        time was exact from its first minute, the median would have carried
        the line's early estimates for ten more)."""
        minute = int(stamp // 60)
        if self._smooth_method != method:
            self._smooth.clear()
            self._smooth_method = method
        while self._smooth and self._smooth[-1][0] > minute:
            self._smooth.pop()  # the clock stepped back: drop "future" entries
        if self._smooth and self._smooth[-1][0] >= minute:
            return
        self._smooth.append((minute, raw.timestamp(), stamp))
        while len(self._smooth) > ETA_SMOOTH_MINUTES:
            self._smooth.popleft()

    def restore(self, session: CookSession, stored: dict[str, Any]) -> None:
        """State of a stored session (``as_store`` keys)."""
        start = session.start_temperature
        self.reset()
        self.curve = curve_from_data(stored.get("curve"))
        try:
            count = max(0, int(stored.get("stall_count", 0)))
        except (TypeError, ValueError):
            count = 0
        stalled = bool(stored.get("stalled", False))
        # Added in 0.6.0b3: older stores have neither (a restart in a dip then
        # starts the confirmation over, as before).
        try:
            tolerated = max(0, int(stored.get("stall_tolerated", 0)))
        except (TypeError, ValueError):
            tolerated = 0
        deep = stored.get("stall_deep") is True
        self.stall = (
            StallState(stalled=True)
            if stalled
            else StallState(
                count=count,
                tolerated=min(tolerated, STALL_TOLERATED_MAX),
                deep=deep and count > 0,
            )
        )
        self.stall_seen = bool(stored.get("stall_seen", stalled))
        try:
            self.rise_at = float(stored["rise_at"])
        except (KeyError, TypeError, ValueError):
            self.rise_at = None
        self.rise_reached = (
            self.rise_at is not None or rise_index(self.curve, start) is not None
        )
        # Unrounded means of the minutes before the settling (stored while
        # it is pending), so a restart during it decides as live would.
        self._means = {int(o): v for o, v in curve_from_data(stored.get("means"))}
        # As found live; not yet: from the curve (the stored means where
        # there are any, else the rounded values with SETTLE_ROUNDING).
        try:
            rate_from: float | None = float(stored["rate_from"])
        except (KeyError, TypeError, ValueError):
            rate_from = None
        self.rate_from = (
            rate_from if rate_from is not None else rate_start(session, self._exact())
        )
        self.peak = self._peak(session)
        try:
            self.stall_exit = int(stored["stall_exit"])
        except (KeyError, TypeError, ValueError):
            self.stall_exit = None
        self.pulls = [
            (float(a), float(b)) for a, b in curve_from_data_float(stored.get("pulls"))
        ]
        self._spreads.extend(
            float(v) for v in stored.get("spreads") or [] if isinstance(v, (int, float))
        )
        # Refitted from the stored curve. On the model before the restart
        # (stored): any plausible fit at once, with the stored unreachable
        # flag (no flip back to the line); else as live, one minute ahead.
        if stored.get("curve_on") is True:
            self._model_passes = CURVE_FIT_ENTER
            fit = self._fit(session)
            if fit is not None:
                self.model = (fit.asymptote, fit.tau)
                self.unreachable = stored.get("unreachable") is True
                end = goal(session)
                if end is not None and fit.asymptote <= end:
                    self.unreachable_reason = REASON_LEVEL
        else:
            self._model_passes = CURVE_FIT_ENTER - 1
            self._refit(session)
        self.held = HeldEta.from_dict(stored.get("held_eta"))
        # A held estimate from before Newton (0.5.1b1: the line) would show
        # until the first new estimate; with an oven temperature above the
        # goal: estimating until Newton has data.
        oven, end = session.oven_temperature, goal(session)
        if (
            self.held is not None
            and self.held.method != METHOD_NEWTON
            and oven is not None
            and end is not None
            and oven > end
        ):
            self.held = None
        self.last_reading = _reading_from_data(stored.get("last_reading"))
        # Added in 0.6.0b3: older stores have neither (empty median, no
        # lower bound); unusable entries are skipped.
        entries = stored.get("eta_smooth")
        for entry in entries if isinstance(entries, list) else []:
            if isinstance(entry, (list, tuple)) and len(entry) == 3:
                try:
                    minute, finish, at = int(entry[0]), float(entry[1]), float(entry[2])
                except (TypeError, ValueError):
                    continue
                if math.isfinite(finish) and math.isfinite(at):
                    self._smooth.append((minute, finish, at))
        method = stored.get("eta_smooth_method")
        self._smooth_method = method if method in METHODS else None
        if self._smooth_method is None:
            self._smooth.clear()
        self.at_least = _opt_datetime(stored.get("finish_at_least"))

    def as_store(self) -> dict[str, Any]:
        """Store content besides the session."""
        return {
            "curve": [[offset, celsius] for offset, celsius in self.curve],
            "stalled": self.stall.stalled,
            "stall_count": self.stall.count,
            "stall_tolerated": self.stall.tolerated,
            "stall_deep": self.stall.deep,
            "stall_seen": self.stall_seen,
            "stall_exit": self.stall_exit,
            # The curve model's state: no flicker after a restart.
            "curve_on": self.model is not None,
            "unreachable": self.unreachable,
            "spreads": list(self._spreads),
            "pulls": [list(p) for p in self.pulls],
            "rate_from": self.rate_from,
            "rise_at": self.rise_at,
            # Only while the settling is pending (a few minutes).
            "means": []
            if self.rate_from is not None
            else [[o, v] for o, v in sorted(self._means.items())[-SETTLE_KEEP:]],
            "held_eta": None if self.held is None else self.held.as_dict(),
            "eta_smooth": [list(entry) for entry in self._smooth],
            "eta_smooth_method": self._smooth_method,
            "finish_at_least": None
            if self.at_least is None
            else self.at_least.isoformat(),
            "last_reading": None
            if self.last_reading is None
            else list(self.last_reading),
        }

    def add_reading(
        self, session: CookSession | None, now: datetime, celsius: float
    ) -> ReadingResult:
        """A probe reading (not in the station) at ``now``."""
        stamp = now.timestamp()
        readings = self.readings
        readings.append((stamp, celsius))
        while readings and readings[0][0] < stamp - ETA_READINGS_KEEP:
            readings.popleft()
        if session is None:
            return ReadingResult({})
        self.last_reading = (stamp, celsius)
        changes: dict[str, Any] = {}
        start = session.start_temperature
        if start is None:
            changes["start_temperature"] = celsius
        elif (
            lowered := lowered_start(session, celsius, self.rise_reached)
        ) is not None:
            changes["start_temperature"] = lowered
        end = goal(session)
        if session.reached_at is None and end is not None and celsius >= end:
            changes["reached_at"] = now
        if changes:
            session = session.with_(**changes)
        self._track_pulls(stamp)
        result = self._add_to_curve(
            session, stamp - session.started.timestamp(), changes
        )
        if self.rate_from is None:
            self._rise_on_reading(session, stamp, celsius)
        # Remember the newest valid estimate (held while none can be made).
        state = self._state(session, stamp, station=False)
        if state is not None and state[0] == ETA_DONE:
            # Done: the next cook of this tracker starts a new median.
            self._smooth.clear()
            self._smooth_method = None
            self.at_least = None
            self._bound, self._bound_on = None, False
        if state is not None and state[0] == ETA_ESTIMATE and state[1] is not None:
            # What is held (and shown) is the smoothed finish, not the raw one.
            self._remember_raw(stamp, state[1], state[2] or METHOD_LINE)
            finish = self.smoothed_finish(stamp, state[1]) or state[1]
            self.held = HeldEta(finish, state[2] or METHOD_LINE, stamp)
            self._held_log.append(self.held)
        while self._held_log and self._held_log[0].at < stamp - ETA_WINDOW:
            self._held_log.popleft()
        self._forget_estimates_in_drop()
        return result

    def _track_pulls(self, stamp: float) -> None:
        """Pulls of the readings (drops) for the curve model; an open one
        holds it."""
        self._drop_open = False
        for drop in drops(self.readings):
            if drop.back is None:
                self._drop_open = True
                continue
            span = (drop.start, drop.back + PULL_CURVE_SETTLE)
            if not any(abs(a - span[0]) < 1 for a, _ in self.pulls):
                self.pulls = [*self.pulls[-9:], span]

    def _forget_estimates_in_drop(self) -> None:
        """Estimates made from the first readings of a drop (before it was
        recognised as one) are dropped: the one before it is held."""
        held = self.held
        drop = last_drop(self.readings)
        if (
            held is None
            or drop is None
            or not drop[0] < held.at < drop[1] + ETA_DROP_SETTLE
        ):
            return
        log = self._held_log
        while log and log[-1].at > drop[0]:
            log.pop()
        while self._smooth and self._smooth[-1][2] > drop[0]:
            self._smooth.pop()
        self.held = log[-1] if log else None

    def _add_to_curve(
        self, session: CookSession, offset: float, changes: dict[str, Any]
    ) -> ReadingResult:
        """Average the readings per minute; a completed minute is a point
        (rise, peak and stall are updated with it)."""
        if offset < 0:
            return ReadingResult(changes)
        celsius = self.readings[-1][1]
        minute = int(offset // CURVE_INTERVAL)
        current = self.minute
        if current is None or current[0] == minute:
            total, count = (0.0, 0) if current is None else current[1:]
            self.minute = (minute, total + celsius, count + 1)
            return ReadingResult(changes)
        self.minute = (minute, celsius, 1)
        done, total, count = current
        if self.curve and self.curve[-1][0] >= done * CURVE_INTERVAL:
            return ReadingResult(changes)  # minute already flushed (restart)
        add_curve_point(self.curve, done * CURVE_INTERVAL, total / count)
        self._means[done * CURVE_INTERVAL] = total / count
        if len(self._means) > CURVE_MAX_POINTS:
            del self._means[min(self._means)]
        start = session.start_temperature
        if not self.rise_reached:
            self.rise_reached = rise_index(self.curve, start) is not None
        if self.rise_reached and self.rate_from is None:
            self.rate_from = rate_start(session, self._exact())

        self.peak = self._peak(session)
        old = self.stall
        self.stall = update_stall(old, session, self.curve, self.peak)
        # The event fires once per cook; a later stall only shows as state.
        event = self.stall.stalled and not old.stalled and not self.stall_seen
        self.stall_seen = self.stall_seen or self.stall.stalled
        # The estimate before the candidate began is the bound: estimates of
        # a dip (a confirmation that started over) are far too late and must
        # not become "not before". A rise at plateau rate or more ends the
        # candidacy.
        if self.stall.pending and not self._bound_on:
            self._bound, self._bound_on = self.held, True
        elif not self.stall.pending and not self.stall.stalled and self._bound_on:
            rate = curve_rate(self.curve)
            if rate is not None and rate * 60 >= STALL_PLATEAU_RATE:
                self._bound, self._bound_on = None, False
        if self.stall.stalled and not old.stalled:
            # The last finish shown before the plateau: not before that.
            bound = self._bound if self._bound_on else self.held
            self.at_least = None if bound is None else bound.finish
        if old.stalled and not self.stall.stalled:
            self.stall_exit = self.curve[-1][0]
            self.at_least = None
            self._bound, self._bound_on = None, False
        self._refit(session)
        return ReadingResult(
            changes,
            point=True,
            stall_changed=self.stall.stalled != old.stalled,
            stall_event=event,
        )

    def _rise_on_reading(
        self, session: CookSession, stamp: float, celsius: float
    ) -> None:
        """The rise on readings, and the fast path (steady_rise): a steady
        rise counts as settled at the rise reading."""
        start = session.start_temperature
        if start is None:
            return
        if self.rise_at is None:
            minutes = [v for _, v in self._exact()]
            base = max(start, min(minutes)) if minutes else start
            if celsius >= base + ETA_MIN_RISE:
                self._rise_count += 1
                if self._rise_count == 1:
                    self._rise_first = stamp
                if self._rise_count >= RISE_READINGS:
                    self.rise_at = self._rise_first
                    self.rise_reached = True
            else:
                self._rise_count = 0
        if self.rise_at is None:
            return
        started = session.started.timestamp()
        points = [(started, start)]
        has_partial = False
        points += [(started + o + CURVE_INTERVAL / 2, v) for o, v in self._exact()]
        if self.minute is not None:
            minute_start = started + self.minute[0] * CURVE_INTERVAL
            partial = [(t, v) for t, v in self.readings if t >= minute_start]
            if partial and partial[-1][0] - partial[0][0] >= STEADY_PARTIAL_S:
                has_partial = True
                points.append(
                    (
                        sum(t for t, _ in partial) / len(partial),
                        sum(v for _, v in partial) / len(partial),
                    )
                )
        if steady_rise(points, has_partial):
            self.rate_from = self.rise_at

    def _fit(self, session: CookSession) -> CurveFit | None:
        """curve_model on the curve from the settling, after a stall only
        from its end (none while it lasts), without the pulls."""
        first = self._first(session)
        if self.stall_seen:
            if self.stall.stalled or self.stall.pending or self.stall_exit is None:
                return None
            after = next(
                (i for i, (o, _) in enumerate(self.curve) if o > self.stall_exit),
                None,
            )
            first = None if first is None or after is None else max(first, after)
        started = session.started.timestamp()
        exclude = [(a - started, b - started) for a, b in self.pulls]
        return curve_model(session, self._exact(), first, exclude)

    def refit(self, session: CookSession) -> None:
        """The curve model for a changed goal (update_cook), at once."""
        self._refit(session)

    def _refit(self, session: CookSession) -> None:
        """The curve model with hysteresis: switched to after CURVE_FIT_ENTER
        minutes in a row with stable fits (or fits agreeing on an asymptote
        near the goal), kept while the fits exist (dropped after
        CURVE_FIT_HOLD minutes without); a jump of A or an open drop holds
        it (CURVE_A_JUMP); ``unreachable`` with its own hysteresis
        (CURVE_UNREACHABLE_ENTER / _LEAVE, CURVE_SPREAD_MINUTES)."""
        if self._drop_open and self.model is not None:
            return  # a pulled probe: keep the model as it is
        fit = self._fit(session)
        end = goal(session)
        if fit is None or end is None:
            self._model_passes = 0
            self._model_misses += 1
            if self._model_misses >= CURVE_FIT_HOLD:
                self.model = None
                self.unreachable = False
                self._spreads.clear()
            return
        self._model_misses = 0
        if self.model is not None and abs(fit.asymptote - self.model[0]) > CURVE_A_JUMP:
            self._jumps += 1
            if self._jumps < CURVE_FIT_HOLD:
                return
        self._jumps = 0
        # A rising (heat turned up): the fits' disagreement says the goal
        # comes sooner, not that it may not come - no error from it.
        self._spreads.append(0.0 if fit.rising else fit.spread)
        error = max(CURVE_SPREAD_FLOOR, statistics.median(self._spreads))
        sensitivity = asymptote_sensitivity(fit.asymptote, fit.newest, end, error)
        if fit.span < CURVE_UNREACHABLE_SPAN_TAU * fit.tau:
            sensitivity = 0.0  # too early to call the goal out of reach
        if self.model is None:
            near = (
                fit.spread <= CURVE_NEAR_SPREAD
                and sensitivity >= CURVE_UNREACHABLE_ENTER
            )
            self._model_passes = self._model_passes + 1 if fit.stable or near else 0
            if self._model_passes < CURVE_FIT_ENTER:
                return
        self.model = (fit.asymptote, fit.tau)
        if self.unreachable:
            self.unreachable = sensitivity > CURVE_UNREACHABLE_LEAVE
        else:
            self.unreachable = sensitivity >= CURVE_UNREACHABLE_ENTER
        self.unreachable_reason = REASON_LEVEL if fit.asymptote <= end else REASON_LATE

    def _exact(self) -> list[tuple[float, float]]:
        """The curve with the unrounded means where known (settling)."""
        return [(o, self._means.get(int(o), v)) for o, v in self.curve]

    def _first(self, session: CookSession) -> int | None:
        """First curve point of the rates (after the settling), or None."""
        if self.rate_from is None:
            return None
        return _first_from(self.curve, session.started.timestamp(), self.rate_from)

    def _peak(self, session: CookSession) -> Peak | None:
        """Peak rate from the first point after the settling; None before."""
        first = self._first(session)
        if first is None:
            return None
        return peak_rate(self.curve, session.start_temperature, first)

    def flush_minute(self) -> None:
        """Add the minute in progress to the curve (end of cook, restart)."""
        current, self.minute = self.minute, None
        if current is None:
            return
        done, total, count = current
        if not self.curve or self.curve[-1][0] < done * CURVE_INTERVAL:
            add_curve_point(self.curve, done * CURVE_INTERVAL, total / count)
            self._means[done * CURVE_INTERVAL] = total / count

    def reading_age(self, now: float) -> float:
        """Seconds since the newest reading (0 without readings)."""
        return now - self.readings[-1][0] if self.readings else 0.0

    def _state(
        self, session: CookSession | None, now: float, *, station: bool
    ) -> tuple[str, datetime | None, str | None] | None:
        return eta_state(
            session,
            self.readings,
            stalled=self.stall.stalled,
            stale=station or self.reading_age(now) > ETA_STALE_AFTER,
            # Risen and settled: before the settling there is no rate.
            risen=self.rate_from is not None,
            pending=self.stall.pending,
            since=self.rate_from,
            model=self.model,
            unreachable=self.unreachable,
        )

    def eta(
        self, session: CookSession | None, now: float, *, station: bool = False
    ) -> tuple[str, datetime | None, str | None] | None:
        """ETA state, finish and method, the held estimate included. An
        estimate keeps its finish for the rest of the wall-clock minute
        while state, method and goal stay (the rate moves with every
        reading; the time wobbled by a minute or two every few seconds)."""
        live = self._state(session, now, station=station)
        state = with_hold(
            live, self.held, now, risen=self.rise_reached, station=station
        )
        if (
            state is None
            or state[0] != ETA_ESTIMATE
            or session is None
            or live is None
            or live[0] != ETA_ESTIMATE
        ):
            # Not a live estimate (a held one is shown as it is: a pull just
            # recognised replaces an estimate made from its first readings).
            self._shown = None
            self.raw_finish = None
            return state
        key = (int(now // 60), state[2], goal(session), session.oven_temperature)
        shown = self._shown
        if shown is not None and shown[0] == key:
            self.raw_finish = shown[2]
            return shown[1]
        raw = state[1]
        smoothed = self.smoothed_finish(now, raw)
        state = (ETA_ESTIMATE, smoothed or raw, state[2])
        self._shown = (key, state, raw)
        self.raw_finish = raw
        return state

    def forecast(
        self, session: CookSession | None, now: float, *, station: bool = False
    ) -> list[list[float]] | None:
        """Forecast curve of the current estimate (forecast_points), from
        the newest curve point (middle of its minute); None without an
        estimate (the held one included) or curve."""
        eta = self.eta(session, now, station=station)
        if (
            session is None
            or eta is None
            or eta[0] != ETA_ESTIMATE
            or eta[1] is None
            or not self.curve
            or (end := goal(session)) is None
        ):
            return None
        offset, celsius = self.curve[-1]
        anchor = (session.started.timestamp() + offset + CURVE_INTERVAL / 2, celsius)
        method = eta[2] or METHOD_LINE
        oven = session.oven_temperature
        if method == METHOD_CURVE:
            # The fitted asymptote shapes it (a held curve estimate without
            # a model any more: straight).
            oven = None if self.model is None else self.model[0]
            if oven is None:
                method = METHOD_LINE
        return forecast_points(method, anchor, eta[1].timestamp(), end, oven)

    def next_change(self, now: float) -> float | None:
        """Seconds until the ETA can change without a reading (stale
        readings, held estimate expiring); None if nothing is due."""
        due = []
        if self.readings:
            due.append(self.readings[-1][0] + ETA_STALE_AFTER)
        if self.held is not None:
            due.append(self.held.at + ETA_HOLD)
            due.append(self.held.finish.timestamp())  # a held finish passing
        future = [t - now for t in due if t >= now]
        return min(future) if future else None


def _reading_from_data(data: Any) -> tuple[float, float] | None:
    """Stored last reading ([unix s, deg C]); None for unusable data."""
    if not isinstance(data, (list, tuple)) or len(data) != 2:
        return None
    try:
        return float(data[0]), float(data[1])
    except (TypeError, ValueError):
        return None
