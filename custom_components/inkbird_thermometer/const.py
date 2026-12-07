"""Constants for the Inkbird Thermometer integration."""

from __future__ import annotations

from typing import Final

DOMAIN: Final = "inkbird_thermometer"

MANUFACTURER: Final = "INKBIRD"
MODEL: Final = "INT-11I-B"

# GATT layout (read from the device 2026-11-22).
SERVICE_UUID: Final = "0000ff00-0000-1000-8000-00805f9b34fb"
# Probe temperature (read, notify).
CHAR_TEMPERATURE: Final = "0000ff01-0000-1000-8000-00805f9b34fb"
# Command channel (read, notify, write without response).
CHAR_COMMAND: Final = "0000ff02-0000-1000-8000-00805f9b34fb"
# Status bits (read, notify), see protocol.parse_status.
CHAR_STATUS: Final = "0000ff03-0000-1000-8000-00805f9b34fb"
# Short history (read): one value per minute.
CHAR_HISTORY: Final = "0000ff04-0000-1000-8000-00805f9b34fb"
# Standard battery level: byte 0 station/booster, byte 1 probe.
CHAR_BATTERY: Final = "00002a19-0000-1000-8000-00805f9b34fb"

# Models with the INT-11I-B protocol, longest name first. The advertised
# local name is the model name (INT-11I-B-P also matches the INT-11I-B
# prefix). Only the INT-11I-B is tested; the Inkbird app (2.1.19) drives
# the INT-11I-B-P and ISVT-11-B through the same protocol code.
MODELS: Final = ("INT-11I-B-P", "INT-11I-B", "ISVT-11-B")
# Advertised local name prefixes (the device sometimes advertises "INKBIRD").
LOCAL_NAMES: Final = ("INT-11I-B", "ISVT-11-B")
LOCAL_NAME_ALT: Final = "INKBIRD"
# Config entry data: model from the advertised name.
CONF_MODEL: Final = "model"


def model_from_name(name: str | None) -> str | None:
    """Model for an advertised name (or entry title), None if none matches."""
    if not name:
        return None
    for model in MODELS:
        if name.startswith(model):
            return model
    return None


# Only connect at startup when the device advertised within this many
# seconds; HA keeps a switched-off device in its history for minutes and a
# connect attempt to it only blocks until the BLE stack gives up.
ADVERTISEMENT_MAX_AGE: Final = 10  # seconds

# How long to wait for the device's answer to a command (challenge,
# auth result, target ack). A response timeout, not a delay.
RESPONSE_TIMEOUT: Final = 5.0  # seconds

# Target temperature entity range. The device limit is unknown; the
# protocol (u16, deg F x 100) could carry up to 655 deg F.
TARGET_MIN_C: Final = 0
TARGET_MAX_C: Final = 150

# Oven (chamber) temperature: start_cook field and number entity (0 = clear).
OVEN_MIN_C: Final = 30
OVEN_MAX_C: Final = 300

# Timer duration entity (minutes; the app's wheel allows 23 h 59 min).
TIMER_MIN_MINUTES: Final = 1
TIMER_MAX_MINUTES: Final = 1439
TIMER_DEFAULT_MINUTES: Final = 60

# Calibration entity range in deg C (app: -7..+7 deg C / -12..+12 deg F).
CALIBRATION_MIN_C: Final = -7
CALIBRATION_MAX_C: Final = 7

# Alarm event types (rising edges of the ff03 status bits).
EVENT_TARGET_REACHED: Final = "target_reached"
EVENT_TOO_COLD: Final = "too_cold"
EVENT_PRE_ALARM: Final = "pre_alarm"
EVENT_OVER_TEMPERATURE: Final = "over_temperature"
EVENT_TIMER_DONE: Final = "timer_done"
EVENT_PROBE_BATTERY_LOW: Final = "probe_battery_low"
# Not a device alarm: fired by the integration when a cook enters the stall.
EVENT_STALL: Final = "stall"
EVENT_TYPES: Final = (
    EVENT_TARGET_REACHED,
    EVENT_TOO_COLD,
    EVENT_PRE_ALARM,
    EVENT_OVER_TEMPERATURE,
    EVENT_TIMER_DONE,
    EVENT_PROBE_BATTERY_LOW,
    EVENT_STALL,
)

# Services
SERVICE_START_COOK: Final = "start_cook"
SERVICE_UPDATE_COOK: Final = "update_cook"
SERVICE_FINISH_COOK: Final = "finish_cook"

# Probe number used for all commands (the INT-11I-B has one probe).
PROBE: Final = 1

# Generic Access (1800) / Generic Attribute (1801): never subscribed.
GENERIC_SERVICE_UUIDS: Final = frozenset(
    {
        "00001800-0000-1000-8000-00805f9b34fb",
        "00001801-0000-1000-8000-00805f9b34fb",
    }
)

# Cooking session storage (one file per config entry).
SESSION_STORAGE_VERSION: Final = 1


def session_storage_key(entry_id: str) -> str:
    """Storage key of an entry's cooking session."""
    return f"{DOMAIN}.session.{entry_id}"


# Cook history storage (finished cooks, one file per config entry).
HISTORY_STORAGE_VERSION: Final = 1


def history_storage_key(entry_id: str) -> str:
    """Storage key of an entry's cook history."""
    return f"{DOMAIN}.{entry_id}.cooks"


# Recent starts (the last distinct start_cook calls, one file per config entry).
RECENT_STORAGE_VERSION: Final = 1
RECENT_MAX: Final = 4


def recent_storage_key(entry_id: str) -> str:
    """Storage key of an entry's recent starts."""
    return f"{DOMAIN}.{entry_id}.recent"


def recent_signal(entry_id: str) -> str:
    """Dispatcher signal for a change of an entry's recent starts. It belongs
    to the entry, not to a coordinator: a websocket subscription survives a
    reload of the entry and keeps no coordinator alive."""
    return f"{DOMAIN}_recent_{entry_id}"


# Lovelace card served by the integration.
CARD_FILENAME: Final = "inkbird-cook-card.js"
CARD_URL: Final = f"/{DOMAIN}/{CARD_FILENAME}"
