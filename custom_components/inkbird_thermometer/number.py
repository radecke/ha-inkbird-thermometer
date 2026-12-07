"""Numbers for the Inkbird INT-11I-B.

Target, lower limit, pre-alarm, calibration (device values), timer duration and oven
temperature (kept in Home Assistant).
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from homeassistant.components.number import (
    NumberDeviceClass,
    NumberEntity,
    NumberEntityDescription,
    NumberMode,
    RestoreNumber,
)
from homeassistant.const import EntityCategory, UnitOfTemperature, UnitOfTime
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback
from homeassistant.util.unit_conversion import TemperatureConverter

from .const import (
    CALIBRATION_MAX_C,
    CALIBRATION_MIN_C,
    DOMAIN,
    OVEN_MAX_C,
    OVEN_MIN_C,
    TARGET_MAX_C,
    TARGET_MIN_C,
    TIMER_MAX_MINUTES,
    TIMER_MIN_MINUTES,
)
from .coordinator import InkbirdConfigEntry, InkbirdCoordinator, InkbirdData
from .entity import InkbirdEntity
from .protocol import (
    CALIBRATION_C_FACTOR,
    PRE_ALARM_MAX_C,
    pre_alarm_c_to_f,
    pre_alarm_f_to_c,
)

# One command at a time over the single BLE link.
PARALLEL_UPDATES = 1


@dataclass(frozen=True, kw_only=True)
class InkbirdNumberEntityDescription(NumberEntityDescription):
    """Number backed by a device value."""

    value_fn: Callable[[InkbirdData], float | None]
    set_fn: Callable[[InkbirdCoordinator, float], Awaitable[None]]


def _calibration(data: InkbirdData) -> float | None:
    if data.calibration_f100 is None:
        return None
    return round(data.calibration_f100 / CALIBRATION_C_FACTOR, 1)


NUMBERS: tuple[InkbirdNumberEntityDescription, ...] = (
    InkbirdNumberEntityDescription(
        key="target_temperature",
        translation_key="target_temperature",
        device_class=NumberDeviceClass.TEMPERATURE,
        native_unit_of_measurement=UnitOfTemperature.CELSIUS,
        # The device's own limit is unknown; 0-150 deg C covers cooking.
        native_min_value=TARGET_MIN_C,
        native_max_value=TARGET_MAX_C,
        native_step=1,
        mode=NumberMode.BOX,
        value_fn=lambda d: d.target,
        set_fn=lambda c, v: c.async_set_target(v),
    ),
    InkbirdNumberEntityDescription(
        key="low_temperature",
        translation_key="low_temperature",
        device_class=NumberDeviceClass.TEMPERATURE,
        native_unit_of_measurement=UnitOfTemperature.CELSIUS,
        native_min_value=TARGET_MIN_C,
        native_max_value=TARGET_MAX_C,
        native_step=1,
        mode=NumberMode.BOX,
        value_fn=lambda d: d.low,
        set_fn=lambda c, v: c.async_set_low(v),
    ),
    InkbirdNumberEntityDescription(
        key="pre_alarm",
        translation_key="pre_alarm",
        # A distance before the target, not an absolute temperature: the
        # device class temperature_delta converts it without an offset (the
        # unit option deg F shows 5 deg C as 9 deg F), unlike temperature. The
        # unit system alone does not convert it.
        device_class=NumberDeviceClass.TEMPERATURE_DELTA,
        native_unit_of_measurement=UnitOfTemperature.CELSIUS,
        # 0 = off. The device holds whole deg F; a distance that is not a
        # whole deg C is shown rounded.
        native_min_value=0,
        native_max_value=PRE_ALARM_MAX_C,
        native_step=1,
        mode=NumberMode.BOX,
        value_fn=lambda d: pre_alarm_f_to_c(d.pre_alarm_f),
        set_fn=lambda c, v: c.async_set_pre_alarm(pre_alarm_c_to_f(round(v))),
    ),
    InkbirdNumberEntityDescription(
        key="calibration",
        translation_key="calibration",
        # A temperature offset: no device class, it must not be converted
        # like an absolute temperature.
        native_unit_of_measurement=UnitOfTemperature.CELSIUS,
        native_min_value=CALIBRATION_MIN_C,
        native_max_value=CALIBRATION_MAX_C,
        native_step=1,
        mode=NumberMode.BOX,
        entity_category=EntityCategory.CONFIG,
        value_fn=_calibration,
        set_fn=lambda c, v: c.async_set_calibration(round(v)),
    ),
)

TIMER_DURATION = NumberEntityDescription(
    key="timer_duration",
    translation_key="timer_duration",
    device_class=NumberDeviceClass.DURATION,
    native_unit_of_measurement=UnitOfTime.MINUTES,
    native_min_value=TIMER_MIN_MINUTES,
    native_max_value=TIMER_MAX_MINUTES,
    native_step=1,
    mode=NumberMode.BOX,
)

OVEN_TEMPERATURE = NumberEntityDescription(
    key="oven_temperature",
    translation_key="oven_temperature",
    device_class=NumberDeviceClass.TEMPERATURE,
    native_unit_of_measurement=UnitOfTemperature.CELSIUS,
    # 0 clears the value.
    native_min_value=0,
    native_max_value=OVEN_MAX_C,
    native_step=1,
    mode=NumberMode.BOX,
)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: InkbirdConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Set up the numbers."""
    coordinator = entry.runtime_data
    async_add_entities(
        [
            *(InkbirdNumber(coordinator, description) for description in NUMBERS),
            InkbirdTimerDurationNumber(coordinator, TIMER_DURATION),
            InkbirdOvenTemperatureNumber(coordinator, OVEN_TEMPERATURE),
        ]
    )


class InkbirdNumber(InkbirdEntity, NumberEntity):
    """Value read from the device; set values follow the device's answer.

    The device works in whole deg F, so a target in deg C comes back
    rounded (37 deg C -> 99 deg F -> 37.2 deg C).
    """

    entity_description: InkbirdNumberEntityDescription

    @property
    def native_value(self) -> float | None:
        """Value the device last reported (None = none set or not known)."""
        return self.entity_description.value_fn(self.coordinator.data)

    async def async_set_native_value(self, value: float) -> None:
        """Send the new value."""
        await self.entity_description.set_fn(self.coordinator, value)


class InkbirdTimerDurationNumber(InkbirdEntity, RestoreNumber):
    """Duration used by the timer start buttons (kept in Home Assistant)."""

    @property
    def available(self) -> bool:
        """A local setting: always available."""
        return True

    async def async_added_to_hass(self) -> None:
        """Restore the last duration."""
        await super().async_added_to_hass()
        last = await self.async_get_last_number_data()
        if last is not None and last.native_value is not None:
            self.coordinator.timer_minutes = int(last.native_value)

    @property
    def native_value(self) -> float:
        """Current duration in minutes."""
        return self.coordinator.timer_minutes

    async def async_set_native_value(self, value: float) -> None:
        """Store the duration."""
        self.coordinator.timer_minutes = int(value)
        self.async_write_ha_state()


class InkbirdOvenTemperatureNumber(InkbirdEntity, NumberEntity):
    """Oven (chamber) temperature of the running cook, for the ETA.

    Stored in the session, never sent to the thermometer. Range 0-300 deg C:
    the minimum (0 deg C, shown as 32 deg F to deg F users) clears it,
    anything above it and below 30 deg C is refused (not an oven), 30-300
    sets it. Home Assistant converts the user's unit to deg C before
    async_set_native_value, so the checks work in deg C.
    """

    @property
    def available(self) -> bool:
        """Available while a session runs (connected or not)."""
        return self.coordinator.session is not None

    @property
    def native_value(self) -> float | None:
        """Oven temperature of the session (None = not given)."""
        session = self.coordinator.session
        return None if session is None else session.oven_temperature

    async def async_set_native_value(self, value: float) -> None:
        """Store the value in the session (the minimum clears it)."""
        # Tolerance: 32 deg F converted back may miss 0 deg C by a rounding.
        if value <= self.native_min_value + 1e-6:
            self.coordinator.async_set_oven_temperature(None)
            return
        if value < OVEN_MIN_C:
            raise ServiceValidationError(
                translation_domain=DOMAIN,
                translation_key="oven_out_of_range",
                translation_placeholders={
                    "min": self._shown(OVEN_MIN_C),
                    "max": self._shown(OVEN_MAX_C),
                    "clear": self._shown(self.native_min_value),
                },
            )
        self.coordinator.async_set_oven_temperature(value)

    def _shown(self, celsius: float) -> str:
        """A deg C value in the unit the user sees, with its symbol."""
        unit = self.unit_of_measurement or UnitOfTemperature.CELSIUS
        if unit != UnitOfTemperature.CELSIUS:
            celsius = TemperatureConverter.convert(
                celsius, UnitOfTemperature.CELSIUS, unit
            )
        return f"{round(celsius):g} {unit}"
