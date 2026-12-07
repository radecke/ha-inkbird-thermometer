"""Services of the Inkbird INT-11I-B integration."""

from __future__ import annotations

import math
from typing import Any

import voluptuous as vol

from homeassistant.config_entries import ConfigEntryState
from homeassistant.core import HomeAssistant, ServiceCall, callback
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.service import async_extract_config_entry_ids

from . import presets
from .const import (
    DOMAIN,
    OVEN_MAX_C,
    OVEN_MIN_C,
    SERVICE_FINISH_COOK,
    SERVICE_START_COOK,
    SERVICE_UPDATE_COOK,
    TARGET_MAX_C,
    TARGET_MIN_C,
)
from .coordinator import InkbirdCoordinator
from .foods import FOOD_CUSTOM_KEY, FOOD_KEYS, FOODS_BY_KEY, LEVEL_KEYS
from .protocol import (
    DONENESS_BYTES,
    FOOD_INDEX_MAX,
    MODE_HIGH,
    MODE_LOW,
    MODE_RANGE,
    PRE_ALARM_MAX_C,
    pre_alarm_c_to_f,
)

ATTR_TARGET = "target"
ATTR_LOW = "low"
ATTR_MODE = "mode"
ATTR_PRE_ALARM = "pre_alarm"
ATTR_FOOD = "food"
ATTR_DONENESS_LEVEL = "doneness_level"
ATTR_FOOD_INDEX = "food_index"
ATTR_DONENESS = "doneness"
ATTR_OVEN_TEMPERATURE = "oven_temperature"

SERVICE_MODES = {"target": MODE_HIGH, "range": MODE_RANGE, "low": MODE_LOW}
FOOD_INDEX_CUSTOM = 26  # wire byte 0x1b, what the integration sends by default

_TEMPERATURE = vol.All(vol.Coerce(float), vol.Range(min=TARGET_MIN_C, max=TARGET_MAX_C))


def _pre_alarm(value: Any) -> int:
    """Pre-alarm in whole deg C: a number 0-140 (0 = off) or the string
    "off" (the select of 0.5 offered "off", "5", "10", "20", "30")."""
    if value == "off":
        return 0
    try:
        number = float(value)
    except (TypeError, ValueError) as err:
        raise vol.Invalid("pre-alarm must be a number of °C or off") from err
    if isinstance(value, bool) or not math.isfinite(number) or number != int(number):
        raise vol.Invalid("pre-alarm must be a whole number of °C")
    if not 0 <= number <= PRE_ALARM_MAX_C:
        raise vol.Invalid(f"pre-alarm must be between 0 and {PRE_ALARM_MAX_C} °C")
    return int(number)


START_COOK_SCHEMA = cv.make_entity_service_schema(
    {
        vol.Optional(ATTR_TARGET): _TEMPERATURE,
        vol.Optional(ATTR_LOW): _TEMPERATURE,
        vol.Optional(ATTR_MODE): vol.In(SERVICE_MODES),
        # No defaults for these three: which one applies depends on whether the
        # call names a food of the list (``food``) or an app food.
        vol.Optional(ATTR_PRE_ALARM): _pre_alarm,
        vol.Optional(ATTR_FOOD): vol.In(FOOD_KEYS),
        vol.Optional(ATTR_DONENESS_LEVEL): vol.In(LEVEL_KEYS),
        vol.Optional(ATTR_FOOD_INDEX): vol.All(
            vol.Coerce(int), vol.Range(min=0, max=FOOD_INDEX_MAX)
        ),
        vol.Optional(ATTR_DONENESS): vol.All(
            vol.Coerce(int), vol.Range(min=0, max=len(DONENESS_BYTES) - 1)
        ),
        vol.Optional(ATTR_OVEN_TEMPERATURE): vol.All(
            vol.Coerce(float), vol.Range(min=OVEN_MIN_C, max=OVEN_MAX_C)
        ),
    }
)
# No defaults: a missing field keeps the running cook's value.
UPDATE_COOK_SCHEMA = cv.make_entity_service_schema(
    {
        vol.Optional(ATTR_TARGET): _TEMPERATURE,
        vol.Optional(ATTR_LOW): _TEMPERATURE,
        vol.Optional(ATTR_MODE): vol.In(SERVICE_MODES),
        vol.Optional(ATTR_PRE_ALARM): _pre_alarm,
    }
)
FINISH_COOK_SCHEMA = cv.make_entity_service_schema({})


async def _coordinators(call: ServiceCall) -> list[InkbirdCoordinator]:
    """Coordinators of the loaded entries the call targets."""
    hass = call.hass
    coordinators = [
        entry.runtime_data
        for entry_id in await async_extract_config_entry_ids(call)
        if (entry := hass.config_entries.async_get_entry(entry_id)) is not None
        and entry.domain == DOMAIN
        and entry.state is ConfigEntryState.LOADED
    ]
    if not coordinators:
        raise ServiceValidationError(
            translation_domain=DOMAIN, translation_key="no_target_device"
        )
    return coordinators


def _mode(call: ServiceCall) -> int:
    """Explicit mode, else range with target + low, low alone, or target."""
    if (mode := call.data.get(ATTR_MODE)) is not None:
        return SERVICE_MODES[mode]
    has_target = ATTR_TARGET in call.data
    if ATTR_LOW in call.data:
        return MODE_RANGE if has_target else MODE_LOW
    return MODE_HIGH


def _food_plan(call: ServiceCall) -> tuple[float | None, int, str, str | None]:
    """Target (deg C), pre-alarm (deg C), food and doneness key of a food of
    the list (``food``).

    The doneness is the given ``doneness_level``, else the food's default; a
    food with one target takes no level. Without ``target`` (and in target
    mode) the target is the temperature of that level. Without ``pre_alarm``
    the pre-alarm of target mode is the food's carry-over distance (custom: off);
    a given one, 0 included, wins. A given target other than the level's
    clears the doneness (the target is the user's).
    """
    food = FOODS_BY_KEY[call.data[ATTR_FOOD]]
    level: str | None = call.data.get(ATTR_DONENESS_LEVEL)
    if food.key == FOOD_CUSTOM_KEY or food.target is not None:
        if level is not None:
            raise ServiceValidationError(
                translation_domain=DOMAIN, translation_key="doneness_not_available"
            )
        resolved = None
    else:
        resolved = level if level is not None else food.default
        if food.celsius(resolved) is None:
            raise ServiceValidationError(
                translation_domain=DOMAIN, translation_key="doneness_not_available"
            )
    mode = _mode(call)
    target: float | None = call.data.get(ATTR_TARGET)
    preset = food.celsius(resolved)
    if target is None and mode == MODE_HIGH and preset is not None:
        target = float(preset)
    pre_alarm: int
    if ATTR_PRE_ALARM in call.data:
        pre_alarm = call.data[ATTR_PRE_ALARM]
    else:
        pre_alarm = food.pre_alarm if mode == MODE_HIGH else 0
    if target is not None and preset is not None and target != preset:
        resolved = None
    return target, pre_alarm, food.key, resolved


def _preset_target(call: ServiceCall) -> tuple[int, int | None]:
    """Doneness index and the exact deg F x 100 target of a food preset.

    A preset food (0-25) without ``target`` takes the app's temperature for
    the doneness (default: the food's default); a ``target`` equal to the
    preset's deg C value is sent as the preset's deg F value. Anything else
    keeps the deg C target (None here) and the given doneness.
    """
    food_index: int = call.data.get(ATTR_FOOD_INDEX, FOOD_INDEX_CUSTOM)
    doneness: int | None = call.data.get(ATTR_DONENESS)
    preset = presets.lookup(food_index, doneness)
    target: float | None = call.data.get(ATTR_TARGET)
    if not presets.doneness_choices(food_index):
        return doneness or 0, None
    if target is None and ATTR_LOW not in call.data:
        if preset is None:
            raise ServiceValidationError(
                translation_domain=DOMAIN, translation_key="doneness_not_available"
            )
        return preset.doneness_index, preset.f100
    if preset is not None and target is not None and target == preset.celsius:
        return preset.doneness_index, preset.f100
    return presets.DONENESS_DEFAULT if doneness is None else doneness, None


async def _async_start_cook(call: ServiceCall) -> None:
    mode = _mode(call)
    food_key: str | None = None
    doneness_key: str | None = None
    if ATTR_FOOD in call.data:
        if ATTR_FOOD_INDEX in call.data or ATTR_DONENESS in call.data:
            raise ServiceValidationError(
                translation_domain=DOMAIN, translation_key="food_and_index"
            )
        # A food of the list: the device gets custom + the target in whole
        # deg F; the food stays in the integration.
        target, pre_alarm, food_key, doneness_key = _food_plan(call)
        doneness, high_f100 = 0, None
        food_byte = FOOD_INDEX_CUSTOM + 1
    else:
        food_index = call.data.get(ATTR_FOOD_INDEX, FOOD_INDEX_CUSTOM)
        if (retired := presets.RETIRED_FOODS.get(food_index)) is not None:
            raise ServiceValidationError(
                translation_domain=DOMAIN,
                translation_key="food_retired",
                translation_placeholders={
                    "index": str(food_index),
                    "replacement": str(retired),
                },
            )
        doneness, high_f100 = _preset_target(call)
        target = call.data.get(ATTR_TARGET)
        pre_alarm = call.data.get(ATTR_PRE_ALARM, 0)
        # Wire byte = food index + 1 (INT11iDefaultPresetModel).
        food_byte = food_index + 1
    for coordinator in await _coordinators(call):
        await coordinator.async_start_cook(
            mode,
            target,
            call.data.get(ATTR_LOW),
            pre_alarm_f=pre_alarm_c_to_f(pre_alarm),
            doneness=DONENESS_BYTES[doneness],
            food=food_byte,
            high_f100=high_f100,
            oven_temperature=call.data.get(ATTR_OVEN_TEMPERATURE),
            food_key=food_key,
            doneness_key=doneness_key,
        )


async def _async_update_cook(call: ServiceCall) -> None:
    mode = call.data.get(ATTR_MODE)
    pre_alarm = call.data.get(ATTR_PRE_ALARM)
    for coordinator in await _coordinators(call):
        await coordinator.async_update_cook(
            None if mode is None else SERVICE_MODES[mode],
            call.data.get(ATTR_TARGET),
            call.data.get(ATTR_LOW),
            pre_alarm_f=None if pre_alarm is None else pre_alarm_c_to_f(pre_alarm),
        )


async def _async_finish_cook(call: ServiceCall) -> None:
    for coordinator in await _coordinators(call):
        await coordinator.async_clear_target()


@callback
def async_setup_services(hass: HomeAssistant) -> None:
    """Register the services (once, independent of config entries)."""
    hass.services.async_register(
        DOMAIN, SERVICE_START_COOK, _async_start_cook, schema=START_COOK_SCHEMA
    )
    hass.services.async_register(
        DOMAIN, SERVICE_UPDATE_COOK, _async_update_cook, schema=UPDATE_COOK_SCHEMA
    )
    hass.services.async_register(
        DOMAIN, SERVICE_FINISH_COOK, _async_finish_cook, schema=FINISH_COOK_SCHEMA
    )
