"""Diagnostics for the Inkbird INT-11I-B (BLE addresses redacted)."""

from __future__ import annotations

from dataclasses import asdict
from typing import Any

from homeassistant.components.diagnostics import async_redact_data
from homeassistant.const import CONF_ADDRESS
from homeassistant.core import HomeAssistant
from homeassistant.util import dt as dt_util

from .coordinator import InkbirdConfigEntry
from .presets import read_cook_record

TO_REDACT = {CONF_ADDRESS, "mac", "probe_address"}


async def async_get_config_entry_diagnostics(
    hass: HomeAssistant, entry: InkbirdConfigEntry
) -> dict[str, Any]:
    """Connection state, decoded values and the last raw payloads."""
    coordinator = entry.runtime_data
    ack = coordinator.last_target_ack
    info = coordinator.device_info
    alarm_mode = coordinator.alarm_mode_info
    history = coordinator.history
    status = coordinator.data.status
    return {
        "entry": {"data": async_redact_data(dict(entry.data), TO_REDACT)},
        "connected": coordinator.connected,
        "authenticated": coordinator.authenticated,
        "data": asdict(coordinator.data),
        # ff03 as bit numbers (LSB first per byte), incl. undecoded bits.
        "status_bits_set": None
        if status is None
        else [bit for bit in range(status.bit_length()) if status >> bit & 1],
        # 0x15: station and probe firmware, probe RSSI (read once per connection).
        "device_info": None
        if info is None
        else async_redact_data(asdict(info), TO_REDACT),
        # 0x11: alarm mode / repeat, read only, meaning partly unknown.
        "alarm_mode": None if alarm_mode is None else asdict(alarm_mode),
        # 0x20 after the time sync (unix seconds echoed by the device).
        "time_sync_ack": coordinator.time_sync_ack,
        # ff04 short history read after connecting: one value per minute.
        "history": None
        if history is None
        else {
            "start": dt_util.utc_from_timestamp(history.start).isoformat(),
            "interval_seconds": 60,
            "samples_celsius": list(history.samples),
        },
        # ff01 byte 2: meaning unknown, logged for later decoding.
        "temperature_unknown_byte": coordinator.temperature_unknown_byte,
        "last_target_ack": None if ack is None else asdict(ack),
        # Cooking session (persisted across restarts).
        "session": None
        if coordinator.session is None
        else coordinator.session.as_dict(),
        # Per-minute curve and stall state of the session.
        "curve_points": len(coordinator.curve),
        "peak_rate_c_per_min": None
        if coordinator.peak is None
        else round(coordinator.peak.rate * 60, 3),
        "peak_temperature": None
        if coordinator.peak is None
        else round(coordinator.peak.temperature, 1),
        "stalled": coordinator.stalled,
        "stall_confirm_minutes": coordinator.tracker.stall.count,
        "stall_seen": coordinator.stall_seen,
        "rise_reached": coordinator.tracker.rise_reached,
        "rate_from": coordinator.tracker.rate_from,
        # Curve model (method curve): fitted asymptote and time constant.
        "curve_model": None
        if coordinator.tracker.model is None
        else {
            "asymptote": round(coordinator.tracker.model[0], 1),
            "tau_min": round(coordinator.tracker.model[1] / 60, 1),
        },
        # Last valid estimate, held while no new one can be computed.
        "held_eta": None
        if coordinator.tracker.held is None
        else coordinator.tracker.held.as_dict(),
        # Finished cooks (second store): count and the last one without curve.
        "cook_history": {
            "count": len(coordinator.cook_history),
            "last": None
            if not coordinator.cook_history
            else {
                key: value
                for key, value in read_cook_record(coordinator.cook_history[-1]).items()
                if key != "curve"
            }
            | {"curve_points": len(coordinator.cook_history[-1].get("curve", []))},
        },
        "last_error_codes": [f"{code:02x}" for code in coordinator.last_errors],
        # Last payload per ff02 command byte (hex), incl. undecoded ones.
        "last_frames": dict(coordinator.last_frames),
        # Last raw payload per characteristic (hex), incl. ff03-ff06.
        "last_payloads": dict(coordinator.last_payloads),
    }
