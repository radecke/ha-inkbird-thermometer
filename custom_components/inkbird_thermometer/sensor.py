"""Sensors for the Inkbird INT-11I-B."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from homeassistant.components.sensor import (
    SensorDeviceClass,
    SensorEntity,
    SensorEntityDescription,
    SensorStateClass,
)
from homeassistant.const import (
    PERCENTAGE,
    SIGNAL_STRENGTH_DECIBELS_MILLIWATT,
    EntityCategory,
    UnitOfTemperature,
)
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback
from homeassistant.util import dt as dt_util

from . import presets
from .coordinator import InkbirdConfigEntry, InkbirdCoordinator, InkbirdData
from .entity import InkbirdEntity
from .protocol import BIT_TIMER_RUNNING, status_bit
from .session import (
    ETA_ESTIMATE,
    ETA_STALL,
    ETA_STATES,
    ETA_UNREACHABLE,
    METHOD_CURVE,
    session_doneness,
    session_food,
)

PARALLEL_UPDATES = 0


@dataclass(frozen=True, kw_only=True)
class InkbirdSensorEntityDescription(SensorEntityDescription):
    """Sensor description with a value extractor."""

    value_fn: Callable[[InkbirdData], float | int | datetime | None]


def _timer_end(data: InkbirdData) -> datetime | None:
    """End of a running countdown (device clock = unix time, synced)."""
    timer = data.timer
    if timer is None or not timer.countdown or not timer.end:
        return None
    if data.status is not None and not status_bit(data.status, BIT_TIMER_RUNNING):
        return None
    return dt_util.utc_from_timestamp(timer.end)


SENSORS: tuple[InkbirdSensorEntityDescription, ...] = (
    InkbirdSensorEntityDescription(
        key="temperature",
        translation_key="temperature",
        device_class=SensorDeviceClass.TEMPERATURE,
        native_unit_of_measurement=UnitOfTemperature.CELSIUS,
        state_class=SensorStateClass.MEASUREMENT,
        suggested_display_precision=1,
        value_fn=lambda d: d.temperature,
    ),
    InkbirdSensorEntityDescription(
        key="probe_battery",
        translation_key="probe_battery",
        device_class=SensorDeviceClass.BATTERY,
        native_unit_of_measurement=PERCENTAGE,
        state_class=SensorStateClass.MEASUREMENT,
        entity_category=EntityCategory.DIAGNOSTIC,
        value_fn=lambda d: d.probe_battery,
    ),
    InkbirdSensorEntityDescription(
        key="station_battery",
        translation_key="station_battery",
        device_class=SensorDeviceClass.BATTERY,
        native_unit_of_measurement=PERCENTAGE,
        state_class=SensorStateClass.MEASUREMENT,
        entity_category=EntityCategory.DIAGNOSTIC,
        value_fn=lambda d: d.station_battery,
    ),
    InkbirdSensorEntityDescription(
        key="timer_end",
        translation_key="timer_end",
        device_class=SensorDeviceClass.TIMESTAMP,
        value_fn=_timer_end,
    ),
    InkbirdSensorEntityDescription(
        key="probe_signal",
        translation_key="probe_signal",
        device_class=SensorDeviceClass.SIGNAL_STRENGTH,
        native_unit_of_measurement=SIGNAL_STRENGTH_DECIBELS_MILLIWATT,
        state_class=SensorStateClass.MEASUREMENT,
        entity_category=EntityCategory.DIAGNOSTIC,
        entity_registry_enabled_default=False,
        # Read once per connection (0x15 device info).
        value_fn=lambda d: d.probe_rssi,
    ),
)


@dataclass(frozen=True, kw_only=True)
class InkbirdSessionSensorEntityDescription(SensorEntityDescription):
    """Cooking session sensor: value from the coordinator's session."""

    value_fn: Callable[[InkbirdCoordinator], float | str | datetime | None]
    # False: available while disconnected (the session outlives the link).
    needs_connection: bool = True


def _session_food(coordinator: InkbirdCoordinator) -> str | None:
    session = coordinator.session
    return None if session is None else session_food(session)


def _session_doneness(coordinator: InkbirdCoordinator) -> str | None:
    """Doneness, only for foods with a choice (the integration's list or the
    app's)."""
    session = coordinator.session
    return None if session is None else session_doneness(session)


def _eta_state(coordinator: InkbirdCoordinator) -> str | None:
    eta = coordinator.session_eta
    return None if eta is None else eta[0]


SESSION_SENSORS: tuple[InkbirdSessionSensorEntityDescription, ...] = (
    InkbirdSessionSensorEntityDescription(
        key="cook_progress",
        translation_key="cook_progress",
        native_unit_of_measurement=PERCENTAGE,
        suggested_display_precision=0,
        value_fn=lambda c: c.session_progress,
    ),
    InkbirdSessionSensorEntityDescription(
        key="cook_finish",
        translation_key="cook_finish",
        device_class=SensorDeviceClass.TIMESTAMP,
        value_fn=lambda c: c.session_finish,
    ),
    InkbirdSessionSensorEntityDescription(
        key="cook_eta",
        translation_key="cook_eta",
        device_class=SensorDeviceClass.ENUM,
        options=list(ETA_STATES),
        value_fn=_eta_state,
        # State from the session: ``done`` survives a disconnect.
        needs_connection=False,
    ),
    InkbirdSessionSensorEntityDescription(
        key="cook_start",
        translation_key="cook_start",
        device_class=SensorDeviceClass.TIMESTAMP,
        value_fn=lambda c: c.session.started if c.session else None,
        needs_connection=False,
    ),
    InkbirdSessionSensorEntityDescription(
        key="cook_food",
        translation_key="cook_food",
        device_class=SensorDeviceClass.ENUM,
        options=list(presets.FOOD_STATE_KEYS),
        value_fn=_session_food,
        needs_connection=False,
    ),
    InkbirdSessionSensorEntityDescription(
        key="cook_doneness",
        translation_key="cook_doneness",
        device_class=SensorDeviceClass.ENUM,
        options=list(presets.DONENESS_KEYS),
        value_fn=_session_doneness,
        needs_connection=False,
    ),
)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: InkbirdConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Set up the sensors."""
    coordinator = entry.runtime_data
    async_add_entities(
        [
            *(InkbirdSensor(coordinator, description) for description in SENSORS),
            *(
                InkbirdSessionSensor(coordinator, description)
                for description in SESSION_SENSORS
            ),
        ]
    )


class InkbirdSensor(InkbirdEntity, SensorEntity):
    """Value pushed by the thermometer."""

    entity_description: InkbirdSensorEntityDescription

    @property
    def native_value(self) -> float | int | datetime | None:
        """Return the latest value."""
        return self.entity_description.value_fn(self.coordinator.data)


class InkbirdSessionSensor(InkbirdEntity, SensorEntity):
    """Value of the cooking session."""

    entity_description: InkbirdSessionSensorEntityDescription
    # cook_eta's forecast: a view of the current estimate, worthless in the
    # history; recorded, every new curve would be a new attributes row.
    # The asymptote of the curve model (method curve) is refitted every
    # minute: not recorded either.
    # The raw finish (before the median) and the plateau's lower bound are
    # views too: not recorded.
    _unrecorded_attributes = frozenset(
        {"forecast", "asymptote", "raw_finish", "finish_at_least"}
    )

    @property
    def available(self) -> bool:
        """Session values stay available while the thermometer is off."""
        return not self.entity_description.needs_connection or super().available

    @property
    def native_value(self) -> float | str | datetime | None:
        """Return the session value."""
        return self.entity_description.value_fn(self.coordinator)

    @property
    def extra_state_attributes(self) -> dict[str, Any] | None:
        """cook_eta: ``risen`` (the probe has risen ETA_MIN_RISE: the card
        names the rise only before that; changes once per cook), the method
        (line / newton / curve, with the fitted ``asymptote`` deg C for
        curve) and the forecast curve ([[unix s, deg C], ...] up to
        the finish) while there is an estimate; method curve and the
        asymptote in state unreachable; ``raw_finish`` (ISO time) the
        estimate before the median while there is one; ``finish_at_least``
        (ISO time) in state stall, the last finish shown before the plateau
        while it is still ahead; ``reached_at`` (ISO time) once the goal was
        reached."""
        if self.entity_description.key != "cook_eta":
            return None
        attributes: dict[str, Any] = {}
        eta = self.coordinator.session_eta
        if eta is not None:
            attributes["risen"] = self.coordinator.tracker.rise_reached
        if eta is not None and eta[0] == ETA_UNREACHABLE:
            # The goal may not be reached: method curve and the asymptote
            # (the card shows it instead of a time).
            attributes["method"] = eta[2]
            # level: A at or below the goal; late: above it, the time too
            # uncertain.
            attributes["reason"] = self.coordinator.tracker.unreachable_reason
            model = self.coordinator.tracker.model
            if model is not None:
                attributes["asymptote"] = round(model[0], 1)
        if eta is not None and eta[0] == ETA_ESTIMATE:
            attributes["method"] = eta[2]
            model = self.coordinator.tracker.model
            if eta[2] == METHOD_CURVE and model is not None:
                attributes["asymptote"] = round(model[0], 1)
            if (forecast := self.coordinator.session_forecast) is not None:
                attributes["forecast"] = forecast
            if (raw := self.coordinator.tracker.raw_finish) is not None:
                attributes["raw_finish"] = raw.isoformat()
        if eta is not None and eta[0] == ETA_STALL:
            # While the core temperature stands still: the last smoothed
            # finish before the plateau, if still ahead (not before).
            at_least = self.coordinator.tracker.at_least
            if at_least is not None and at_least > dt_util.utcnow():
                attributes["finish_at_least"] = at_least.isoformat()
        session = self.coordinator.session
        if session is not None and session.reached_at is not None:
            attributes["reached_at"] = session.reached_at.isoformat()
        return attributes or None
