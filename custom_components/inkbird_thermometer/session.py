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
from typing import Any, NamedTuple

from homeassistant.util import dt as dt_util

from .presets import DONENESS_KEYS, FOOD_KEYS
from .protocol import MODE_HIGH, MODE_LOW, MODE_RANGE

# ETA: least-squares line over the readings of the last ETA_WINDOW seconds.
ETA_WINDOW = 300.0
# At least this much data (seconds between first and last reading in the
# window) and this many readings, else no estimate.
ETA_MIN_SPAN = 120.0
ETA_MIN_POINTS = 3
# No estimate until the probe is this many deg C above the start
# temperature: the first minutes (probe settling in the food) say little.
# Decided on the per-minute curve (rise_index), live and after a restart.
ETA_MIN_RISE = 6.0
# No new estimate when the newest reading is older than this (seconds):
# thermometer off or out of range, the last rate says nothing any more.
ETA_STALE_AFTER = 300.0
# A result further away than this (seconds) is no estimate (rate near 0).
ETA_MAX_REMAINING = 86400.0
# After the rise, the last estimate is held (state estimate, same finish
# and method) for up to this many seconds while no new one can be
# computed; only then the state goes back to estimating.
ETA_HOLD = 1800.0
# After a drop of more than STALL_MAX_DROP in the readings (probe pulled or
# re-seated) the rate ignores the readings up to the drop's lowest point
# plus this many seconds (rebound) and needs a full ETA_WINDOW after that.
ETA_DROP_SETTLE = 420.0
# Readings kept in memory (seconds): the window and enough before it to
# see the high before a drop.
ETA_READINGS_KEEP = 1800.0

# ETA states (sensor cook_eta) and methods (its attribute "method").
ETA_ESTIMATING = "estimating"
ETA_ESTIMATE = "estimate"
ETA_STALL = "stall"
ETA_DONE = "done"
ETA_STATES = (ETA_ESTIMATING, ETA_ESTIMATE, ETA_STALL, ETA_DONE)
METHOD_LINE = "line"
METHOD_NEWTON = "newton"

# Newton's law of heating (oven temperature known) once the rise slows
# down: the 5-minute rate of the curve (NEWTON_RATE_WINDOW) below this
# fraction of the cook's peak rate on NEWTON_INFLECTION_MINUTES
# consecutive curve points; chosen once, kept (see newton_inflection).
NEWTON_INFLECTION_FRACTION = 0.9
NEWTON_RATE_WINDOW = 300.0
NEWTON_INFLECTION_MINUTES = 3

# Per-minute curve of the whole cook: (seconds since the start, mean deg C).
CURVE_INTERVAL = 60
CURVE_MAX_POINTS = 1440  # 24 h; older points are dropped beyond that

# Stall (evaporative cooling plateau of large cuts), by food preset key.
LARGE_FOODS = frozenset(
    {
        "beef_brisket",
        "pork_shoulder",
        "bbq_ribs",
        "roast",
        "ribs",
        "fresh_ham",
        "turkey",
        "custom",
    }
)
# Rates for the stall: least-squares slope over this many seconds of the
# curve, with at least STALL_RATE_MIN_SPAN seconds covered (a full window,
# one missed minute tolerated).
STALL_RATE_WINDOW = 600.0
STALL_RATE_MIN_SPAN = STALL_RATE_WINDOW - CURVE_INTERVAL
STALL_TEMP_MIN = 60.0
STALL_TEMP_MAX = 80.0
# The goal must be at least this far above the temperature (keeps
# sous-vide and other cooks close to their goal out).
STALL_MIN_GOAL_GAP = 10.0
# The cook must have risen at least this fast (deg C per minute) before.
STALL_MIN_PEAK_RATE = 0.1
# Enter below this fraction of the peak rate.
STALL_ENTER_FRACTION = 1 / 3
# Plateau: the current rate must also be below this (deg C per minute) ...
STALL_PLATEAU_RATE = 0.05
# ... and at or above this; below it the probe falls (pulled, resting).
STALL_MIN_RATE = -0.01
# ... and the newest point within this many deg C of the maximum (a cooling
# probe is no stall). The maximum counts from the last drop of more than
# STALL_MAX_DROP (probe re-seated) or from the rise, whichever is later.
STALL_MAX_GAP = 1.0
# The condition must hold on this many consecutive curve points (minutes)
# before the stall shows and its event fires.
STALL_CONFIRM = 20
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
                food_index=_opt_int(data.get("food_index")),
                doneness_index=_opt_int(data.get("doneness_index")),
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


def rise_rate(readings: Sequence[tuple[float, float]]) -> float | None:
    """Slope (deg C per second) of the readings in the ETA window.

    ``readings``: (unix seconds, deg C), oldest first. Ordinary least
    squares over the readings of the last ETA_WINDOW seconds (counted
    from the newest one); None with less than ETA_MIN_SPAN seconds or
    ETA_MIN_POINTS readings. Readings up to ETA_DROP_SETTLE seconds after
    the end of the last drop (drop_end) do not count, and after a drop the
    remaining readings must span a full ETA_WINDOW.
    """
    end = drop_end(readings)
    if end is not None:
        readings = [(t, v) for t, v in readings if t >= end + ETA_DROP_SETTLE]
        # After a drop: a full window of settled readings (the rebound's
        # tail would make the first short windows too steep).
        if not readings or readings[-1][0] - readings[0][0] < ETA_WINDOW:
            return None
    return _slope(readings, ETA_WINDOW, ETA_MIN_SPAN)


def drop_end(readings: Sequence[tuple[float, float]]) -> float | None:
    """Time of the end of the last drop in the readings (see last_drop)."""
    drop = last_drop(readings)
    return None if drop is None else drop[1]


def last_drop(
    readings: Sequence[tuple[float, float]],
) -> tuple[float, float] | None:
    """(start, end) times of the last drop in the readings, None without one.

    A drop: a reading more than STALL_MAX_DROP below the highest reading
    before it (probe pulled or re-seated); it starts at that highest
    reading. Its end is its lowest reading before the probe rises again by
    more than STALL_MAX_DROP (re-seated) or, still falling or out of the
    food, the lowest reading so far. The search for a later drop starts
    again at that end.
    """
    drop: tuple[float, float] | None = None
    high, high_index = -math.inf, 0
    index, count = 0, len(readings)
    while index < count:
        v = readings[index][1]
        if v >= high - STALL_MAX_DROP:
            if v >= high:
                high, high_index = v, index
            index += 1
            continue
        low_index, low = index, v
        index += 1
        while index < count:
            v = readings[index][1]
            if v > low + STALL_MAX_DROP:
                break
            if v <= low:
                low_index, low = index, v
            index += 1
        drop = (readings[high_index][0], readings[low_index][0])
        # Start again at the end of the drop (re-seated: its rebound).
        high, high_index = low, low_index
        index = low_index + 1
    return drop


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
    curve: Sequence[tuple[float, float]], start_temperature: float | None
) -> Peak | None:
    """Highest 10-minute slope of the curve after the rise (see rise_index).

    Slides the STALL_RATE_WINDOW window over the curve (ending at each
    point); only windows that start at or after the first point
    ETA_MIN_RISE above the start count, so probe settling and insertion
    are ignored. Windows that touch a drop of more than STALL_MAX_DROP or
    the STALL_RATE_WINDOW seconds after it (probe pulled and re-seated,
    rebound) are skipped too. None while no window has enough data.
    """
    first = rise_index(curve, start_temperature)
    if first is None:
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
    """True for foods that can stall (LARGE_FOODS, by preset key)."""
    index = session.food_index
    if index is None or not 0 <= index < len(FOOD_KEYS):
        return False
    return FOOD_KEYS[index] in LARGE_FOODS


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
    session: CookSession, curve: Sequence[tuple[float, float]], peak: Peak | None
) -> bool:
    """True when the newest curve point looks like a stall.

    All of: a large food; STALL_TEMP_MIN <= T <= STALL_TEMP_MAX; the goal
    at least STALL_MIN_GOAL_GAP above T; T within STALL_MAX_GAP of the
    maximum (reference_max); a peak rate of at least STALL_MIN_PEAK_RATE
    deg C/min; a current 10-minute rate below STALL_ENTER_FRACTION of the
    peak, below STALL_PLATEAU_RATE and at or above STALL_MIN_RATE deg
    C/min; with an oven temperature also below STALL_NEWTON_FRACTION of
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
        and current * 60 >= STALL_MIN_RATE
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
    met stall_condition (confirmation)."""

    stalled: bool = False
    count: int = 0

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
    this point); the stall starts on the STALL_CONFIRM-th.
    """
    if session is None or not curve:
        return StallState()
    if state.stalled:
        return StallState() if stall_exits(session, curve, peak) else state
    if not stall_condition(session, curve, peak):
        return StallState()
    count = state.count + 1
    if count >= STALL_CONFIRM:
        return StallState(stalled=True)
    return StallState(count=count)


def newton_inflection(
    curve: Sequence[tuple[float, float]],
    start_temperature: float | None,
    peak: Peak | None,
) -> bool:
    """True when the cook is past the inflection point (Newton model).

    The 5-minute slope (NEWTON_RATE_WINDOW) of the curve, ending at each of
    the last NEWTON_INFLECTION_MINUTES points, is below
    NEWTON_INFLECTION_FRACTION of the peak rate. Windows that start before
    the rise or touch a drop of more than STALL_MAX_DROP and its rebound
    (STALL_RATE_WINDOW) do not count.
    """
    first = rise_index(curve, start_temperature)
    if peak is None or first is None:
        return False
    part = curve[first:]
    if len(part) < NEWTON_INFLECTION_MINUTES:
        return False
    blocks = _drop_blocks(part)
    for back in range(NEWTON_INFLECTION_MINUTES):
        window = part[: len(part) - back]
        t_end = window[-1][0]
        if t_end - NEWTON_RATE_WINDOW < part[0][0] or _touches_block(
            t_end - NEWTON_RATE_WINDOW, t_end, blocks
        ):
            return False
        rate = _slope(window, NEWTON_RATE_WINDOW, NEWTON_RATE_WINDOW - CURVE_INTERVAL)
        if rate is None or rate >= NEWTON_INFLECTION_FRACTION * peak.rate:
            return False
    return True


def eta_state(
    session: CookSession | None,
    readings: Sequence[tuple[float, float]],
    *,
    stalled: bool = False,
    newton: bool = False,
    stale: bool = False,
    risen: bool | None = None,
    pending: bool = False,
) -> tuple[str, datetime | None, str | None] | None:
    """ETA state, estimated finish and method from the current data alone
    (without the held estimate, see with_hold).

    None without a session or goal (lower-limit-only mode). Otherwise:

    - ``done``: the goal was reached once (``reached_at``, sticky even if
      the temperature falls again) or the newest reading is at or above it;
    - ``stall``: the cook is in the stall (no number);
    - ``estimating``: no readings; ``stale`` (probe in the station or the
      newest reading older than ETA_STALE_AFTER, decided by the caller);
      ``pending`` (a stall being confirmed); not ``risen`` (ETA_MIN_RISE,
      decided by the caller on the curve; None: the newest reading against
      the start temperature, for callers without a curve); no rate
      (rise_rate: too few readings, or a drop being settled); a rate of 0
      or less; or a result that is not finite or more than
      ETA_MAX_REMAINING away;
    - ``estimate``: a finish time with method ``newton`` (``newton``: past
      the inflection, see newton_inflection, with the oven temperature
      above the goal) or ``line`` (straight line at the current rate).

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
    rate = rise_rate(readings)
    if rate is None or rate <= 0:
        return ETA_ESTIMATING, None, None
    oven = session.oven_temperature
    if newton and oven is not None and oven > end:
        method = METHOD_NEWTON
        remaining = newton_remaining(v_last, end, oven, rate)
    else:
        method = METHOD_LINE
        remaining = (end - v_last) / rate
    if (
        remaining is None
        or not math.isfinite(remaining)
        or not 0 < remaining <= ETA_MAX_REMAINING
    ):
        return ETA_ESTIMATING, None, None
    eta = t_last + remaining
    return ETA_ESTIMATE, dt_util.utc_from_timestamp(round(eta / 60) * 60), method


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
        if finish is None or method not in (METHOD_LINE, METHOD_NEWTON):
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
    probe in the station. ``done``, ``stall`` and a new estimate win.
    """
    if (
        state is None
        or state[0] != ETA_ESTIMATING
        or held is None
        or not risen
        or station
        or now - held.at > ETA_HOLD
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
    food = session.food_index
    doneness = session.doneness_index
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
        "food": FOOD_KEYS[food]
        if food is not None and 0 <= food < len(FOOD_KEYS)
        else None,
        "doneness": DONENESS_KEYS[doneness]
        if doneness is not None and 0 <= doneness < len(DONENESS_KEYS)
        else None,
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
    # The Newton model was chosen with this reading.
    newton_latched: bool = False


class CookTracker:
    """Readings, curve, rise, stall, Newton latch and held ETA of one cook.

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
        self.newton_latched = False
        self.rise_reached = False
        self.held: HeldEta | None = None
        # Recent estimates (the last ETA_WINDOW s), see add_reading.
        self._held_log: deque[HeldEta] = deque()
        self.last_reading: tuple[float, float] | None = None

    @property
    def stalled(self) -> bool:
        """The cook is in a (confirmed) stall."""
        return self.stall.stalled

    def reset(self) -> None:
        """Forget everything (new cook or none)."""
        self.__init__()  # type: ignore[misc]

    def restore(self, session: CookSession, stored: dict[str, Any]) -> None:
        """State of a stored session (``as_store`` keys)."""
        start = session.start_temperature
        self.reset()
        self.curve = curve_from_data(stored.get("curve"))
        self.peak = peak_rate(self.curve, start)
        try:
            count = max(0, int(stored.get("stall_count", 0)))
        except (TypeError, ValueError):
            count = 0
        stalled = bool(stored.get("stalled", False))
        self.stall = StallState(stalled, 0 if stalled else count)
        self.stall_seen = bool(stored.get("stall_seen", stalled))
        self.newton_latched = bool(stored.get("newton", False))
        self.rise_reached = rise_index(self.curve, start) is not None
        self.held = HeldEta.from_dict(stored.get("held_eta"))
        self.last_reading = _reading_from_data(stored.get("last_reading"))

    def as_store(self) -> dict[str, Any]:
        """Store content besides the session."""
        return {
            "curve": [[offset, celsius] for offset, celsius in self.curve],
            "stalled": self.stall.stalled,
            "stall_count": self.stall.count,
            "stall_seen": self.stall_seen,
            "newton": self.newton_latched,
            "held_eta": None if self.held is None else self.held.as_dict(),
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
        result = self._add_to_curve(
            session, stamp - session.started.timestamp(), changes
        )
        # Remember the newest valid estimate (held while none can be made).
        state = self._state(session, stamp, station=False)
        if state is not None and state[0] == ETA_ESTIMATE and state[1] is not None:
            self.held = HeldEta(state[1], state[2] or METHOD_LINE, stamp)
            self._held_log.append(self.held)
        while self._held_log and self._held_log[0].at < stamp - ETA_WINDOW:
            self._held_log.popleft()
        self._forget_estimates_in_drop()
        return result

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
        self.held = log[-1] if log else None

    def _add_to_curve(
        self, session: CookSession, offset: float, changes: dict[str, Any]
    ) -> ReadingResult:
        """Average the readings per minute; a completed minute is a point
        (rise, peak, stall and Newton latch are updated with it)."""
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
        start = session.start_temperature
        if not self.rise_reached:
            self.rise_reached = rise_index(self.curve, start) is not None
        self.peak = peak_rate(self.curve, start)
        old = self.stall
        self.stall = update_stall(old, session, self.curve, self.peak)
        # The event fires once per cook; a later stall only shows as state.
        event = self.stall.stalled and not old.stalled and not self.stall_seen
        self.stall_seen = self.stall_seen or self.stall.stalled
        latched = False
        oven, end = session.oven_temperature, goal(session)
        if (
            not self.newton_latched
            and oven is not None
            and end is not None
            and oven > end
            and newton_inflection(self.curve, start, self.peak)
        ):
            self.newton_latched = latched = True
        return ReadingResult(
            changes,
            point=True,
            stall_changed=self.stall.stalled != old.stalled,
            stall_event=event,
            newton_latched=latched,
        )

    def flush_minute(self) -> None:
        """Add the minute in progress to the curve (end of cook, restart)."""
        current, self.minute = self.minute, None
        if current is None:
            return
        done, total, count = current
        if not self.curve or self.curve[-1][0] < done * CURVE_INTERVAL:
            add_curve_point(self.curve, done * CURVE_INTERVAL, total / count)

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
            newton=self.newton_latched,
            stale=station or self.reading_age(now) > ETA_STALE_AFTER,
            risen=self.rise_reached,
            pending=self.stall.pending,
        )

    def eta(
        self, session: CookSession | None, now: float, *, station: bool = False
    ) -> tuple[str, datetime | None, str | None] | None:
        """ETA state, finish and method, the held estimate included."""
        return with_hold(
            self._state(session, now, station=station),
            self.held,
            now,
            risen=self.rise_reached,
            station=station,
        )

    def next_change(self, now: float) -> float | None:
        """Seconds until the ETA can change without a reading (stale
        readings, held estimate expiring); None if nothing is due."""
        due = []
        if self.readings:
            due.append(self.readings[-1][0] + ETA_STALE_AFTER)
        if self.held is not None:
            due.append(self.held.at + ETA_HOLD)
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
