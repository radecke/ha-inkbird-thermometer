"""Services of the Inkbird INT-11I-B integration."""

from __future__ import annotations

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
from .protocol import (
    DONENESS_BYTES,
    FOOD_INDEX_MAX,
    MODE_HIGH,
    MODE_LOW,
    MODE_RANGE,
    PRE_ALARM_F,
)

ATTR_TARGET = "target"
ATTR_LOW = "low"
ATTR_MODE = "mode"
ATTR_PRE_ALARM = "pre_alarm"
ATTR_FOOD_INDEX = "food_index"
ATTR_DONENESS = "doneness"
ATTR_OVEN_TEMPERATURE = "oven_temperature"

SERVICE_MODES = {"target": MODE_HIGH, "range": MODE_RANGE, "low": MODE_LOW}
# Pre-alarm option (deg C) -> deg F delta, as in the select entity.
PRE_ALARM_OPTIONS = {"off" if c == 0 else str(c): f for c, f in PRE_ALARM_F.items()}
FOOD_INDEX_CUSTOM = 26  # wire byte 0x1b, what the integration sends by default

_TEMPERATURE = vol.All(vol.Coerce(float), vol.Range(min=TARGET_MIN_C, max=TARGET_MAX_C))

START_COOK_SCHEMA = cv.make_entity_service_schema(
    {
        vol.Optional(ATTR_TARGET): _TEMPERATURE,
        vol.Optional(ATTR_LOW): _TEMPERATURE,
        vol.Optional(ATTR_MODE): vol.In(SERVICE_MODES),
        vol.Optional(ATTR_PRE_ALARM, default="off"): vol.In(PRE_ALARM_OPTIONS),
        vol.Optional(ATTR_FOOD_INDEX, default=FOOD_INDEX_CUSTOM): vol.All(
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
        vol.Optional(ATTR_PRE_ALARM): vol.In(PRE_ALARM_OPTIONS),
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


def _preset_target(call: ServiceCall) -> tuple[int, int | None]:
    """Doneness index and the exact deg F x 100 target of a food preset.

    A preset food (0-25) without ``target`` takes the app's temperature for
    the doneness (default: the food's default); a ``target`` equal to the
    preset's deg C value is sent as the preset's deg F value. Anything else
    keeps the deg C target (None here) and the given doneness.
    """
    food_index: int = call.data[ATTR_FOOD_INDEX]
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
    doneness, high_f100 = _preset_target(call)
    mode = _mode(call)
    for coordinator in await _coordinators(call):
        await coordinator.async_start_cook(
            mode,
            call.data.get(ATTR_TARGET),
            call.data.get(ATTR_LOW),
            pre_alarm_f=PRE_ALARM_OPTIONS[call.data[ATTR_PRE_ALARM]],
            doneness=DONENESS_BYTES[doneness],
            # Wire byte = food index + 1 (INT11iDefaultPresetModel).
            food=call.data[ATTR_FOOD_INDEX] + 1,
            high_f100=high_f100,
            oven_temperature=call.data.get(ATTR_OVEN_TEMPERATURE),
        )


async def _async_update_cook(call: ServiceCall) -> None:
    mode = call.data.get(ATTR_MODE)
    pre_alarm = call.data.get(ATTR_PRE_ALARM)
    for coordinator in await _coordinators(call):
        await coordinator.async_update_cook(
            None if mode is None else SERVICE_MODES[mode],
            call.data.get(ATTR_TARGET),
            call.data.get(ATTR_LOW),
            pre_alarm_f=None if pre_alarm is None else PRE_ALARM_OPTIONS[pre_alarm],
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
