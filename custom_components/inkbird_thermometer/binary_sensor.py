"""Binary sensors for the Inkbird INT-11I-B: connection and ff03 status bits."""

from __future__ import annotations

from dataclasses import dataclass

from homeassistant.components.binary_sensor import (
    BinarySensorDeviceClass,
    BinarySensorEntity,
    BinarySensorEntityDescription,
)
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .coordinator import InkbirdConfigEntry
from .entity import InkbirdEntity
from .protocol import (
    BIT_OVER_TEMP,
    BIT_OVER_TEMP_2,
    BIT_PRE_ALARM,
    BIT_PROBE_BATTERY,
    BIT_PROBE_CHARGING,
    BIT_PROBE_CONNECTED,
    BIT_STATION_CHARGING,
    BIT_TARGET_REACHED,
    BIT_TIMER_ALARM,
    BIT_TIMER_RUNNING,
    BIT_TOO_COLD,
    status_bit,
)

PARALLEL_UPDATES = 0

CONNECTED = BinarySensorEntityDescription(
    key="connected",
    translation_key="connected",
    device_class=BinarySensorDeviceClass.CONNECTIVITY,
    entity_category=EntityCategory.DIAGNOSTIC,
)


@dataclass(frozen=True, kw_only=True)
class InkbirdStatusEntityDescription(BinarySensorEntityDescription):
    """Binary sensor on (any of) ff03 status bits."""

    bits: tuple[int, ...]


STATUS_SENSORS: tuple[InkbirdStatusEntityDescription, ...] = (
    InkbirdStatusEntityDescription(
        key="probe_connected",
        translation_key="probe_connected",
        entity_registry_enabled_default=False,
        device_class=BinarySensorDeviceClass.CONNECTIVITY,
        entity_category=EntityCategory.DIAGNOSTIC,
        bits=(BIT_PROBE_CONNECTED,),
    ),
    InkbirdStatusEntityDescription(
        key="probe_charging",
        translation_key="probe_charging",
        entity_registry_enabled_default=False,
        device_class=BinarySensorDeviceClass.BATTERY_CHARGING,
        bits=(BIT_PROBE_CHARGING,),
    ),
    InkbirdStatusEntityDescription(
        key="station_charging",
        translation_key="station_charging",
        entity_registry_enabled_default=False,
        device_class=BinarySensorDeviceClass.BATTERY_CHARGING,
        entity_category=EntityCategory.DIAGNOSTIC,
        bits=(BIT_STATION_CHARGING,),
    ),
    InkbirdStatusEntityDescription(
        key="target_reached",
        translation_key="target_reached",
        bits=(BIT_TARGET_REACHED,),
    ),
    InkbirdStatusEntityDescription(
        key="too_cold",
        translation_key="too_cold",
        device_class=BinarySensorDeviceClass.PROBLEM,
        bits=(BIT_TOO_COLD,),
    ),
    InkbirdStatusEntityDescription(
        key="over_temperature",
        translation_key="over_temperature",
        device_class=BinarySensorDeviceClass.PROBLEM,
        bits=(BIT_OVER_TEMP, BIT_OVER_TEMP_2),
    ),
    InkbirdStatusEntityDescription(
        key="pre_alarm_active",
        translation_key="pre_alarm_active",
        bits=(BIT_PRE_ALARM,),
    ),
    InkbirdStatusEntityDescription(
        key="probe_battery_alarm",
        translation_key="probe_battery_alarm",
        device_class=BinarySensorDeviceClass.PROBLEM,
        bits=(BIT_PROBE_BATTERY,),
    ),
    InkbirdStatusEntityDescription(
        key="timer_alarm",
        translation_key="timer_alarm",
        bits=(BIT_TIMER_ALARM,),
    ),
    InkbirdStatusEntityDescription(
        key="timer_running",
        translation_key="timer_running",
        device_class=BinarySensorDeviceClass.RUNNING,
        bits=(BIT_TIMER_RUNNING,),
    ),
)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: InkbirdConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Set up the binary sensors."""
    coordinator = entry.runtime_data
    async_add_entities(
        [
            InkbirdConnectedSensor(coordinator, CONNECTED),
            *(InkbirdStatusSensor(coordinator, d) for d in STATUS_SENSORS),
        ]
    )


class InkbirdConnectedSensor(InkbirdEntity, BinarySensorEntity):
    """On while connected and authenticated; always available."""

    @property
    def available(self) -> bool:
        """Always available so it can report 'disconnected'."""
        return True

    @property
    def is_on(self) -> bool:
        """Return True while connected and authenticated."""
        return self.coordinator.connected and self.coordinator.authenticated


class InkbirdStatusSensor(InkbirdEntity, BinarySensorEntity):
    """One ff03 status flag; unknown until the first status of a connection."""

    entity_description: InkbirdStatusEntityDescription

    @property
    def is_on(self) -> bool | None:
        """Return True if any of the bits is set."""
        status = self.coordinator.data.status
        if status is None:
            return None
        return any(status_bit(status, bit) for bit in self.entity_description.bits)
