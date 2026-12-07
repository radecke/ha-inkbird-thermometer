"""Connection handling and data push for the Inkbird INT-11I-B."""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Sequence
from dataclasses import dataclass, replace
from datetime import datetime
import logging
import time
from typing import Any, NamedTuple

from bleak.backends.characteristic import BleakGATTCharacteristic
from bleak.backends.device import BLEDevice
from bleak.exc import BleakError
from bleak_retry_connector import BleakClientWithServiceCache, establish_connection
from bluetooth_data_tools import monotonic_time_coarse

from homeassistant.components import bluetooth
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import CALLBACK_TYPE, HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers.dispatcher import async_dispatcher_send
from homeassistant.helpers.event import async_call_later
from homeassistant.helpers.storage import Store
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator
from homeassistant.util import dt as dt_util

from .const import (
    ADVERTISEMENT_MAX_AGE,
    CHAR_BATTERY,
    CHAR_COMMAND,
    CHAR_HISTORY,
    CHAR_STATUS,
    CHAR_TEMPERATURE,
    DOMAIN,
    EVENT_OVER_TEMPERATURE,
    EVENT_PRE_ALARM,
    EVENT_PROBE_BATTERY_LOW,
    EVENT_STALL,
    EVENT_TARGET_REACHED,
    EVENT_TIMER_DONE,
    EVENT_TOO_COLD,
    GENERIC_SERVICE_UUIDS,
    HISTORY_STORAGE_VERSION,
    OVEN_MAX_C,
    OVEN_MIN_C,
    PROBE,
    RECENT_MAX,
    RECENT_STORAGE_VERSION,
    RESPONSE_TIMEOUT,
    SESSION_STORAGE_VERSION,
    TIMER_DEFAULT_MINUTES,
    history_storage_key,
    recent_signal,
    recent_storage_key,
    session_storage_key,
)
from .presets import (
    DONENESS_KEYS,
    FOOD_CUSTOM_KEY,
    FOOD_INDEX_CUSTOM,
    doneness_index_from_byte,
    food_index_from_byte,
    food_key_from_index,
    has_doneness_choice,
    migrate_doneness,
    migrate_food_key,
)
from .protocol import (
    AUTH_REQUEST,
    BIT_OVER_TEMP,
    BIT_OVER_TEMP_2,
    BIT_PRE_ALARM,
    BIT_PROBE_BATTERY,
    BIT_PROBE_CHARGING,
    BIT_TARGET_REACHED,
    BIT_TIMER_ALARM,
    BIT_TOO_COLD,
    CMD_AUTH_CHALLENGE,
    CMD_AUTH_RESPONSE,
    CMD_CALIBRATION,
    CMD_DISPLAY_OFF,
    CMD_NAME,
    CMD_PRE_ALARM,
    CMD_SOUND,
    CMD_TARGET_ACK,
    CMD_TIMER,
    CMD_UNIT,
    DONENESS_BYTES,
    DONENESS_NONE,
    ERROR_NOT_AUTHENTICATED,
    FOOD_CUSTOM,
    INIT_QUERIES,
    MODE_HIGH,
    MODE_LOW,
    MODE_NONE,
    MODE_RANGE,
    NAME_MAX_BYTES,
    PRE_ALARM_MAX_C,
    QUERY_CALIBRATION,
    QUERY_DISPLAY_OFF,
    QUERY_NAME,
    QUERY_SOUND,
    QUERY_TIMER,
    QUERY_UNIT,
    RESET_TIMER,
    AlarmModeInfo,
    DeviceInfo,
    Frame,
    History,
    ProtocolError,
    TargetAck,
    TimerInfo,
    ack_frames,
    build_auth_response,
    build_calibration,
    build_clear_target,
    build_cook,
    build_display_off,
    build_name,
    build_pre_alarm,
    build_sound,
    build_time_sync,
    build_timer,
    build_unit,
    celsius_to_f100,
    parse_alarm_mode,
    parse_auth_result,
    parse_battery,
    parse_calibration,
    parse_challenge,
    parse_device_info,
    parse_display_off,
    parse_error,
    parse_history,
    parse_name,
    parse_pre_alarm,
    parse_sound,
    parse_status,
    parse_target_ack,
    parse_temperature,
    parse_time_sync_ack,
    parse_timer,
    parse_unit,
    pre_alarm_c_to_f,
    pre_alarm_f_to_c,
    split_frames,
    split_frames_partial,
    status_bit,
)
from .session import (
    ETA_ESTIMATE,
    ETA_STALE_AFTER,
    CookSession,
    CookTracker,
    Peak,
    append_history,
    goal,
    history_record,
    progress,
)

_LOGGER = logging.getLogger(__name__)

type InkbirdConfigEntry = ConfigEntry[InkbirdCoordinator]

# Event type -> ff03 bits whose rising edge (any of them) fires it.
EVENT_BITS: dict[str, tuple[int, ...]] = {
    EVENT_TARGET_REACHED: (BIT_TARGET_REACHED,),
    EVENT_TOO_COLD: (BIT_TOO_COLD,),
    EVENT_PRE_ALARM: (BIT_PRE_ALARM,),
    EVENT_OVER_TEMPERATURE: (BIT_OVER_TEMP, BIT_OVER_TEMP_2),
    EVENT_TIMER_DONE: (BIT_TIMER_ALARM,),
    EVENT_PROBE_BATTERY_LOW: (BIT_PROBE_BATTERY,),
}

# Seconds the curve's store write waits (one write per minute at most).
CURVE_SAVE_DELAY = 60

# A target ack on a done cook with the temperature at least this many deg C
# below the goal is a new cook (re-started from the Inkbird app).
RESTART_GOAL_GAP = 10.0

# Alarm mode select options.
ALARM_MODES: dict[str, int] = {
    "off": MODE_NONE,
    "target": MODE_HIGH,
    "range": MODE_RANGE,
    "low": MODE_LOW,
}


@dataclass
class _Waiter:
    future: asyncio.Future[Frame]
    # False: an error frame other than "not authenticated" leaves it alone.
    fail_on_error: bool


@dataclass(frozen=True)
class InkbirdData:
    """Latest known values; reset on disconnect."""

    temperature: float | None = None
    station_battery: int | None = None
    probe_battery: int | None = None
    # Target as last acked by the device (None = none / not known yet).
    target: float | None = None
    # Target mode byte (MODE_*), low limit, doneness and food wire bytes.
    target_mode: int | None = None
    low: float | None = None
    doneness: int | None = None
    food: int | None = None
    # Pre-alarm delta in deg F (0 = off).
    pre_alarm_f: int | None = None
    # Settings.
    unit: str | None = None  # "C" / "F"
    sound: bool | None = None
    display_off: int | None = None  # seconds
    calibration_f100: int | None = None
    name: str | None = None
    # ff03 status bits (protocol.parse_status).
    status: int | None = None
    timer: TimerInfo | None = None
    firmware: str | None = None
    probe_rssi: int | None = None


class InkbirdCoordinator(DataUpdateCoordinator[InkbirdData]):
    """Owns the GATT connection and pushes decoded notifications.

    Connects whenever the thermometer advertises and is not connected,
    subscribes to every notify characteristic (the device only answers on
    ff02 after that), authenticates and stays connected.
    """

    config_entry: InkbirdConfigEntry

    def __init__(
        self, hass: HomeAssistant, entry: InkbirdConfigEntry, address: str
    ) -> None:
        """Initialize the coordinator."""
        super().__init__(
            hass,
            _LOGGER,
            config_entry=entry,
            name=f"{DOMAIN} {address}",
            update_interval=None,
        )
        self.address = address
        self.data = InkbirdData()
        self._client: BleakClientWithServiceCache | None = None
        self._connect_lock = asyncio.Lock()
        self._command_lock = asyncio.Lock()
        self._connecting = False
        self._unloading = False
        # True from a lost connection until the next one is up: logs the
        # unavailable/available pair once (not once per failed attempt).
        self._unavailable_logged = False
        # True while a link that finished subscribing is up (not just opened).
        self._link_up = False
        self.authenticated = False
        self._initialized = False
        # Pending answers from the device (ff02), by answer command byte.
        self._waiters: dict[int, list[_Waiter]] = {}
        # Incomplete frame at the end of the last ff02 notification.
        self._rx_rest = b""
        self._alarm_listeners: list[Callable[[str], None]] = []
        # Timer duration for the start buttons (number entity, restored).
        self.timer_minutes: int = TIMER_DEFAULT_MINUTES
        # Last non-zero target values, for switching the alarm mode back on.
        self._last_high_f100: int | None = None
        self._last_low_f100: int | None = None
        # Diagnostics: last raw payload per characteristic, last ack, errors.
        self.last_payloads: dict[str, str] = {}
        self.last_frames: dict[str, str] = {}
        self.temperature_unknown_byte: int | None = None
        self.last_target_ack: TargetAck | None = None
        self.last_errors: list[int] = []
        self.device_info: DeviceInfo | None = None
        self.alarm_mode_info: AlarmModeInfo | None = None
        self.history: History | None = None
        self.time_sync_ack: int | None = None
        # Cooking session (persisted) and recent readings for the ETA.
        self.session: CookSession | None = None
        self._store: Store[dict[str, Any]] = Store(
            hass, SESSION_STORAGE_VERSION, session_storage_key(entry.entry_id)
        )
        # Readings, curve, stall and held ETA of the session.
        self.tracker = CookTracker()
        # Set by start_cook directly before its write (command lock held,
        # initialized): the ack of that write starts a new session.
        self._new_session_requested = False
        # Oven temperature given to start_cook, for the session it starts.
        self._pending_oven_temperature: float | None = None
        # Food and doneness key of the integration's list given to start_cook
        # (the device only gets custom), for the session it starts.
        self._pending_food: tuple[str, str | None] | None = None
        # Ack expected for a target write of ours (start_cook included) that
        # failed after the write (no answer in time): a late ack is ours and
        # only updates the running session.
        self._failed_write: TargetAck | None = None
        # Refreshes the ETA when it can change without a reading (stale
        # readings, held estimate expiring).
        self._stale_unsub: CALLBACK_TYPE | None = None
        # True while a target write of ours waits for its ack (that ack is
        # no restart from the Inkbird app).
        self._own_write = False
        # Finished cooks (second store), for later learning.
        self.cook_history: list[dict[str, Any]] = []
        # Last custom ("Eigene") settings started or changed, deg C, for the
        # card's start form (custom_settings); stored with the history.
        self.custom_settings: dict[str, Any] | None = None
        self._history_store: Store[dict[str, Any]] = Store(
            hass, HISTORY_STORAGE_VERSION, history_storage_key(entry.entry_id)
        )
        # The last RECENT_MAX distinct start_cook calls, newest first.
        self.recent: list[dict[str, Any]] = []
        self._recent_store: Store[dict[str, Any]] = Store(
            hass, RECENT_STORAGE_VERSION, recent_storage_key(entry.entry_id)
        )

    @property
    def connected(self) -> bool:
        """Return True while a GATT connection is up."""
        return self._client is not None and self._client.is_connected

    async def _async_update_data(self) -> InkbirdData:
        """Push-only coordinator: nothing to fetch."""
        return self.data

    # ------------------------------------------------------------------ setup

    @callback
    def async_start(self) -> CALLBACK_TYPE:
        """Listen for advertisements; return a cancel callback."""
        cancel = bluetooth.async_register_callback(
            self.hass,
            self._async_on_advertisement,
            bluetooth.BluetoothCallbackMatcher(address=self.address, connectable=True),
            bluetooth.BluetoothScanningMode.ACTIVE,
        )
        if self._advertisement_fresh():
            self._schedule_connect()
        else:
            self._clear_advertisement_history()
        return cancel

    async def async_shutdown(self) -> None:
        """Write the session now and disconnect on unload.

        The immediate save cancels a pending delayed write, which could
        otherwise bring back an ended session after a reload or recreate
        the file after the entry was removed.
        """
        if self._unloading:
            return
        self._unloading = True
        self._cancel_stale_timer()
        # The minute in progress belongs to the curve (restart).
        if self.session is not None:
            self.tracker.flush_minute()
        await self._store.async_save(self._store_data())
        self._fail_pending(HomeAssistantError("unloading"))
        client, self._client = self._client, None
        if client is not None and client.is_connected:
            try:
                await client.disconnect()
            except BleakError as err:
                _LOGGER.debug("%s: error during disconnect: %s", self.address, err)
        await super().async_shutdown()

    # -------------------------------------------------------------- connection

    @callback
    def _async_on_advertisement(
        self,
        service_info: bluetooth.BluetoothServiceInfoBleak,
        change: bluetooth.BluetoothChange,
    ) -> None:
        """Connect when the device advertises and we are not connected."""
        _LOGGER.debug(
            "%s: advertisement %s (rssi %s, connected=%s, connecting=%s)",
            self.address,
            service_info.name,
            service_info.rssi,
            self.connected,
            self._connecting,
        )
        if self.connected or self._connecting:
            return
        self._schedule_connect()

    @callback
    def _clear_advertisement_history(self) -> None:
        """Let the next (unchanged) advertisement reach the callback again."""
        bluetooth.async_clear_advertisement_history(self.hass, self.address)

    @callback
    def _advertisement_fresh(self) -> bool:
        info = bluetooth.async_last_service_info(
            self.hass, self.address, connectable=True
        )
        return (
            info is not None
            and monotonic_time_coarse() - info.time <= ADVERTISEMENT_MAX_AGE
        )

    @callback
    def _schedule_connect(self) -> None:
        if self._unloading or self._connecting:
            return
        self._connecting = True
        self.config_entry.async_create_background_task(
            self.hass, self._async_connect_task(), f"{DOMAIN}_connect_{self.address}"
        )

    async def _async_connect_task(self) -> None:
        try:
            if not await self._async_connect() and not self._unloading:
                # Wait for the next advertisement for a new attempt.
                self._clear_advertisement_history()
        finally:
            self._connecting = False

    async def _async_connect(self) -> bool:
        """Connect, subscribe to all notifications, authenticate.

        Returns True when connected (or nothing left to do).
        """
        async with self._connect_lock:
            if self.connected or self._unloading:
                return True
            ble_device: BLEDevice | None = bluetooth.async_ble_device_from_address(
                self.hass, self.address, connectable=True
            )
            if ble_device is None:
                _LOGGER.debug("%s: no connectable BLE device", self.address)
                return False
            _LOGGER.debug("%s: connecting", self.address)
            try:
                client = await establish_connection(
                    BleakClientWithServiceCache,
                    ble_device,
                    ble_device.name or self.address,
                    disconnected_callback=self._on_disconnected,
                )
            except (BleakError, TimeoutError) as err:
                _LOGGER.debug("%s: connect failed: %s", self.address, err)
                return False
            if self._unloading:
                await self._async_disconnect_client(client)
                return True

            self._client = client
            self.authenticated = False
            try:
                await self._async_subscribe_all(client)
            except (BleakError, TimeoutError) as err:
                _LOGGER.debug("%s: subscribing failed: %s", self.address, err)
                self._client = None
                await self._async_disconnect_client(client)
                self.async_update_listeners()
                return False
            _LOGGER.debug("%s: connected", self.address)
            if self._client is client:
                self._link_up = True
                if self._unavailable_logged:
                    self._unavailable_logged = False
                    _LOGGER.info("%s: thermometer is available again", self.address)
            self.async_update_listeners()

        await self._async_read_char(client, CHAR_BATTERY)
        try:
            async with self._command_lock:
                await self._async_authenticate()
                await self._async_initialize()
        except HomeAssistantError as err:
            # Not fatal: temperatures arrive without it; commands retry it.
            _LOGGER.debug("%s: authentication failed: %s", self.address, err)
        # Like the app after its init queries: status bits, short history.
        await self._async_read_char(client, CHAR_STATUS)
        await self._async_read_char(client, CHAR_HISTORY)
        return True

    async def _async_subscribe_all(self, client: BleakClientWithServiceCache) -> None:
        """Enable notifications on every notify/indicate characteristic.

        The device answers on ff02 only once all of them are enabled, as the
        official app does.
        """
        for service in client.services:
            # Generic Access / Generic Attribute: the app never subscribes
            # there, and 2a00 advertises notify but rejects it via proxies.
            if service.uuid.lower() in GENERIC_SERVICE_UUIDS:
                continue
            for char in service.characteristics:
                if not {"notify", "indicate"} & set(char.properties):
                    continue
                _LOGGER.debug("%s: subscribing %s", self.address, char.uuid)
                try:
                    await client.start_notify(
                        char, self._notification_handler(char.uuid)
                    )
                except BleakError as err:
                    if char.uuid.lower() == CHAR_COMMAND:
                        raise
                    _LOGGER.debug(
                        "%s: subscribing %s failed, continuing: %s",
                        self.address,
                        char.uuid,
                        err,
                    )

    def _notification_handler(self, uuid: str):
        def _handler(_char: BleakGATTCharacteristic, data: bytearray) -> None:
            self.handle_notification(uuid, bytes(data))

        return _handler

    async def _async_read_char(
        self, client: BleakClientWithServiceCache, uuid: str
    ) -> None:
        """Read a characteristic once and handle it like a notification.

        Battery (notified only on change), status bits and history.
        """
        try:
            data = await client.read_gatt_char(uuid)
        except (BleakError, TimeoutError) as err:
            _LOGGER.debug("%s: reading %s failed: %s", self.address, uuid, err)
            return
        self.handle_notification(uuid, bytes(data))

    async def _async_disconnect_client(
        self, client: BleakClientWithServiceCache
    ) -> None:
        try:
            await client.disconnect()
        except BleakError as err:
            _LOGGER.debug("%s: error during disconnect: %s", self.address, err)

    def _on_disconnected(self, client: BleakClientWithServiceCache) -> None:
        """Bleak disconnect callback (may not run in the event loop)."""
        self.hass.loop.call_soon_threadsafe(self._async_handle_disconnect, client)

    @callback
    def _async_handle_disconnect(self, client: BleakClientWithServiceCache) -> None:
        if self._client is not client and self._client is not None:
            return  # stale callback from an older connection
        was_up = self._link_up
        self._link_up = False
        self._client = None
        if self._unloading:
            return
        if was_up and not self._unavailable_logged:
            self._unavailable_logged = True
            _LOGGER.info(
                "%s: thermometer is unavailable (connection lost); "
                "reconnecting on the next advertisement",
                self.address,
            )
        _LOGGER.debug("%s: disconnected", self.address)
        self.authenticated = False
        self._initialized = False
        self._failed_write = None
        self._rx_rest = b""
        self._fail_pending(
            HomeAssistantError(
                translation_domain=DOMAIN, translation_key="not_connected"
            )
        )
        self.async_set_updated_data(InkbirdData())
        # Reconnect on the next advertisement, even an unchanged one.
        self._clear_advertisement_history()

    @callback
    def _fail_pending(self, err: Exception, *, only_strict: bool = False) -> None:
        """Fail waiting requests (only those with fail_on_error if only_strict)."""
        for waiters in self._waiters.values():
            for waiter in waiters:
                if only_strict and not waiter.fail_on_error:
                    continue
                if not waiter.future.done():
                    waiter.future.set_exception(err)

    # ------------------------------------------------------------ data in

    @callback
    def handle_notification(self, uuid: str, data: bytes) -> None:
        """Dispatch a notification (or read result) by characteristic."""
        if self._unloading:
            return
        uuid = uuid.lower()
        self.last_payloads[uuid] = data.hex()
        _LOGGER.debug("%s: notify %s %s", self.address, uuid, data.hex())
        if uuid == CHAR_TEMPERATURE:
            reading = parse_temperature(data)
            if reading is None:
                return
            self.temperature_unknown_byte = reading.unknown
            if reading.celsius is not None:
                self._add_reading(reading.celsius)
            self._update(temperature=reading.celsius)
        elif uuid == CHAR_BATTERY:
            station, probe = parse_battery(data)
            self._update(station_battery=station, probe_battery=probe)
        elif uuid == CHAR_COMMAND:
            self._handle_command_data(data)
        elif uuid == CHAR_STATUS:
            self._handle_status(data)
        elif uuid == CHAR_HISTORY and (history := parse_history(data)) is not None:
            self.history = history

    @callback
    def _update(self, **changes: object) -> None:
        new = replace(self.data, **changes)
        if new != self.data:
            self.async_set_updated_data(new)

    @callback
    def _handle_status(self, data: bytes) -> None:
        """ff03: update the status bits, fire alarm events on rising edges."""
        status = parse_status(data)
        if status is None:
            return
        old = self.data.status
        self._update(status=status)
        if old is None:
            return  # first value after connecting: baseline, no events
        for event_type, bits in EVENT_BITS.items():
            if _any_bit(status, bits) and not _any_bit(old, bits):
                _LOGGER.debug("%s: alarm %s", self.address, event_type)
                for listener in list(self._alarm_listeners):
                    listener(event_type)

    @callback
    def async_add_alarm_listener(
        self, listener: Callable[[str], None]
    ) -> CALLBACK_TYPE:
        """Call ``listener(event_type)`` on each new alarm; return a remover."""
        self._alarm_listeners.append(listener)

        @callback
        def _remove() -> None:
            self._alarm_listeners.remove(listener)

        return _remove

    @callback
    def _handle_command_data(self, data: bytes) -> None:
        """Split ff02 data into frames, keeping an incomplete last frame.

        A long answer may be split over notifications: the rest is joined
        with the next notification, unless that one is complete on its own.
        """
        rest, self._rx_rest = self._rx_rest, b""
        candidates = [rest + data, data] if rest else [data]
        parsed: tuple[list[Frame], bytes] | None = None
        for candidate in candidates:
            try:
                frames, tail = split_frames_partial(candidate)
            except ProtocolError as err:
                _LOGGER.debug("%s: %s", self.address, err)
                continue
            if not tail or parsed is None:
                parsed = (frames, tail)
            if not tail:
                break
        if parsed is None:
            return
        frames, tail = parsed
        # Bounded: a tail longer than any frame is garbage.
        self._rx_rest = tail if len(tail) <= 0xFF else b""
        for frame in frames:
            self._handle_frame(frame)

    @callback
    def _handle_frame(self, frame: Frame) -> None:
        _LOGGER.debug("%s: frame in %s", self.address, frame.hex())
        self.last_frames[f"{frame.cmd:02x}"] = frame.payload.hex()
        if (code := parse_error(frame)) is not None:
            self.last_errors = [*self.last_errors[-9:], code]
            if code == ERROR_NOT_AUTHENTICATED:
                self.authenticated = False
                self.async_update_listeners()
            self._fail_pending(
                _DeviceError(code), only_strict=code != ERROR_NOT_AUTHENTICATED
            )
            return
        if self._decode_frame(frame):
            for waiter in self._waiters.get(frame.cmd, ()):
                if not waiter.future.done():
                    waiter.future.set_result(frame)
        else:
            _LOGGER.debug("%s: unhandled frame %s", self.address, frame.hex())

    @callback
    def _decode_frame(self, frame: Frame) -> bool:
        """Update the state from one frame; False if it was not understood."""
        if frame.cmd == CMD_AUTH_CHALLENGE:
            return parse_challenge(frame) is not None
        if frame.cmd == CMD_AUTH_RESPONSE:
            return parse_auth_result(frame) is not None
        if (ack := parse_target_ack(frame)) is not None:
            if ack.probe != PROBE:
                return False
            self._handle_target_ack(ack)
        elif (pre := parse_pre_alarm(frame)) is not None:
            self._update(pre_alarm_f=pre)
            if self.session is not None:
                self._set_session(self.session.with_(pre_alarm=_pre_alarm_c(pre)))
        elif (unit := parse_unit(frame)) is not None:
            self._update(unit=unit)
        elif (sound := parse_sound(frame)) is not None:
            self._update(sound=sound)
        elif (seconds := parse_display_off(frame)) is not None:
            self._update(display_off=seconds)
        elif (calibration := parse_calibration(frame)) is not None:
            self._update(calibration_f100=calibration)
        elif (name := parse_name(frame)) is not None:
            self._update(name=name)
        elif (timer := parse_timer(frame)) is not None:
            self._update(timer=timer)
        elif (info := parse_device_info(frame)) is not None:
            self.device_info = info
            self._update(firmware=info.firmware, probe_rssi=info.probe_rssi)
            self._update_device_registry(info.firmware)
        elif (alarm_mode := parse_alarm_mode(frame)) is not None:
            self.alarm_mode_info = alarm_mode
        elif (seconds := parse_time_sync_ack(frame)) is not None:
            self.time_sync_ack = seconds
        else:
            return False
        return True

    @callback
    def _handle_target_ack(self, ack: TargetAck) -> None:
        # Answer to a write of ours (target, low, alarm mode, pre-alarm,
        # start_cook, clear) or the late answer to a failed one.
        own, self._own_write = self._own_write, False
        late = self._failed_write is not None and ack == self._failed_write
        if late:
            self._failed_write = None
        self.last_target_ack = ack
        if ack.mode & MODE_HIGH and ack.high_f100:
            self._last_high_f100 = ack.high_f100
        if ack.mode & MODE_LOW and ack.low_f100:
            self._last_low_f100 = ack.low_f100
        active = ack.mode != MODE_NONE
        self._update(
            target=ack.target_celsius,
            low=ack.low_celsius,
            target_mode=ack.mode,
            doneness=ack.doneness if active else None,
            food=ack.food if active else None,
        )
        if late:
            # Late answer to a write that failed (start_cook too): the device
            # has the target; the running session takes its values.
            _LOGGER.debug("%s: late ack of a failed target write", self.address)
        self._session_from_ack(ack, own=own or late)

    @callback
    def _update_device_registry(self, firmware: str) -> None:
        """Firmware of the station as the device's sw_version."""
        registry = dr.async_get(self.hass)
        for device in dr.async_entries_for_config_entry(
            registry, self.config_entry.entry_id
        ):
            if device.sw_version != firmware:
                registry.async_update_device(device.id, sw_version=firmware)

    # ------------------------------------------------------------ data out

    async def _async_write(self, data: bytes) -> None:
        client = self._client
        if client is None or not client.is_connected:
            raise HomeAssistantError(
                translation_domain=DOMAIN, translation_key="not_connected"
            )
        _LOGGER.debug("%s: write %s", self.address, data.hex())
        try:
            await client.write_gatt_char(CHAR_COMMAND, data, response=False)
        except (BleakError, TimeoutError) as err:
            raise HomeAssistantError(
                translation_domain=DOMAIN,
                translation_key="write_failed",
                translation_placeholders={"error": str(err)},
            ) from err

    def _expect(self, cmd: int, *, fail_on_error: bool = True) -> _Waiter:
        waiter = _Waiter(self.hass.loop.create_future(), fail_on_error)
        self._waiters.setdefault(cmd, []).append(waiter)
        return waiter

    def _forget(self, cmd: int, waiter: _Waiter) -> None:
        waiters = self._waiters.get(cmd, [])
        if waiter in waiters:
            waiters.remove(waiter)
        if not waiters:
            self._waiters.pop(cmd, None)
        if not waiter.future.done():
            waiter.future.cancel()

    async def _async_request(self, writes: Sequence[bytes], response_cmd: int) -> Frame:
        """Write ``writes`` in order and wait for a frame ``response_cmd``."""
        waiter = self._expect(response_cmd)
        try:
            for data in writes:
                await self._async_write(data)
            async with asyncio.timeout(RESPONSE_TIMEOUT):
                return await waiter.future
        except TimeoutError as err:
            raise HomeAssistantError(
                translation_domain=DOMAIN, translation_key="no_response"
            ) from err
        finally:
            self._forget(response_cmd, waiter)

    async def _async_authenticate(self) -> None:
        """Challenge/response handshake; caller holds the command lock."""
        frame = await self._async_request([AUTH_REQUEST], CMD_AUTH_CHALLENGE)
        challenge = parse_challenge(frame)
        assert challenge is not None  # checked in _decode_frame
        response = build_auth_response(challenge, time.time_ns() // 1_000_000)
        frame = await self._async_request([response], CMD_AUTH_RESPONSE)
        if not parse_auth_result(frame):
            self.authenticated = False
            self.async_update_listeners()
            raise HomeAssistantError(
                translation_domain=DOMAIN, translation_key="auth_rejected"
            )
        _LOGGER.debug("%s: authenticated", self.address)
        self.authenticated = True
        self.async_update_listeners()

    async def _async_initialize(self) -> None:
        """Clock and all setting queries, like the app after authenticating.

        Caller holds the command lock. Sends every query, then waits (at
        most RESPONSE_TIMEOUT) until each has been answered; missing or
        refused answers are only logged. The answers update the state in
        _decode_frame.
        """
        waiters = {
            cmd: self._expect(cmd, fail_on_error=False) for _, cmd in INIT_QUERIES
        }
        try:
            await self._async_write(build_time_sync(time.time_ns() // 1_000_000))
            for query, _ in INIT_QUERIES:
                await self._async_write(query)
            _, pending = await asyncio.wait(
                [w.future for w in waiters.values()], timeout=RESPONSE_TIMEOUT
            )
            not_authenticated = False
            for cmd, waiter in waiters.items():
                if not waiter.future.done() or waiter.future.cancelled():
                    continue
                err = waiter.future.exception()
                if isinstance(err, _DeviceError):
                    not_authenticated |= err.code == ERROR_NOT_AUTHENTICATED
            if not_authenticated:
                raise _DeviceError(ERROR_NOT_AUTHENTICATED)
            if pending:
                _LOGGER.debug(
                    "%s: no answer to init queries %s",
                    self.address,
                    sorted(
                        f"{cmd:02x}"
                        for cmd, w in waiters.items()
                        if not w.future.done()
                    ),
                )
        finally:
            for cmd, waiter in waiters.items():
                self._forget(cmd, waiter)
        self._initialized = True

    async def _async_command(
        self,
        writes: Sequence[bytes] | Callable[[], Sequence[bytes]],
        response_cmd: int | None,
        *,
        before_write: Callable[[], None] | None = None,
    ) -> Frame | None:
        """Send commands (authenticating and initializing first if needed).

        Waits for a frame ``response_cmd`` (None: the command has no answer).
        Re-authenticates once when the device reports "not authenticated".
        ``writes`` may be a function: it is called with the command lock
        held, after the initialization (values of the state at that time;
        it may raise to cancel). ``before_write`` runs after it, directly
        before the writes.
        """
        async with self._command_lock:
            for attempt in range(2):
                try:
                    if not self.authenticated:
                        await self._async_authenticate()
                    if not self._initialized:
                        await self._async_initialize()
                    if callable(writes):
                        writes = writes()
                    if before_write is not None:
                        before_write()
                    if response_cmd is None:
                        for data in writes:
                            await self._async_write(data)
                        return None
                    return await self._async_request(writes, response_cmd)
                except _DeviceError as err:
                    if err.code != ERROR_NOT_AUTHENTICATED or attempt:
                        raise HomeAssistantError(
                            translation_domain=DOMAIN,
                            translation_key="device_error",
                            translation_placeholders={"code": f"{err.code:02x}"},
                        ) from err
            raise AssertionError("unreachable")

    # ------------------------------------------------------------ cooking

    async def _async_cook(
        self,
        mode: int,
        high_f100: int | None,
        low_f100: int | None,
        *,
        pre_alarm_f: int,
        doneness: int,
        food: int,
        new_session: bool = False,
        oven_temperature: float | None = None,
        food_key: str | None = None,
        doneness_key: str | None = None,
    ) -> None:
        """Validate and send a target; the state follows the 0x02 answer.

        ``new_session``: the ack of this write starts a new session with
        ``oven_temperature`` and the food of the integration's list
        (``food_key``, ``doneness_key``; None: the device's food). Armed only directly before the write, so an
        ack of the initialization (0x02 query) cannot start it; if the
        command fails after the write, a late ack only updates the running
        session (values, no new cook). Every ack of this write is ``own``:
        no restart from the Inkbird app.
        """
        cook = _Cook(mode, high_f100, low_f100, pre_alarm_f, doneness, food)
        _cook_frame(cook)  # validation errors before connecting
        await self._async_cook_resolved(
            lambda: cook,
            new_session=new_session,
            oven_temperature=oven_temperature,
            food_key=food_key,
            doneness_key=doneness_key,
        )

    async def _async_cook_resolved(
        self,
        resolve: Callable[[], _Cook],
        *,
        new_session: bool = False,
        oven_temperature: float | None = None,
        food_key: str | None = None,
        doneness_key: str | None = None,
    ) -> None:
        """_async_cook with the values from ``resolve``, called with the
        command lock held (after a queued command, on the state it left)."""
        self._failed_write = None
        armed = False
        data = b""

        def _writes() -> list[bytes]:
            nonlocal data
            data = _cook_frame(resolve())
            return [data]

        def _arm() -> None:
            nonlocal armed
            armed = True
            self._own_write = True
            if new_session:
                self._new_session_requested = True
                self._pending_oven_temperature = oven_temperature
                self._pending_food = (
                    None if food_key is None else (food_key, doneness_key)
                )

        try:
            await self._async_command(_writes, CMD_TARGET_ACK, before_write=_arm)
        except HomeAssistantError:
            if armed and self._own_write:
                # Written, but no (good) answer: remember the ack it would
                # get; a late one is still ours (no new cook, no restart).
                cook = split_frames(data)[0]
                self._failed_write = parse_target_ack(
                    Frame(CMD_TARGET_ACK, cook.payload)
                )
            raise
        finally:
            self._own_write = False
            self._new_session_requested = False
            self._pending_oven_temperature = None
            self._pending_food = None

    def _current_extras(self) -> dict[str, int]:
        """Pre-alarm, doneness and food of the running cook (defaults if none)."""
        data = self.data
        active = bool(data.target_mode)
        return {
            "pre_alarm_f": data.pre_alarm_f or 0,
            "doneness": data.doneness
            if active and data.doneness is not None
            else DONENESS_NONE,
            "food": data.food if active and data.food is not None else FOOD_CUSTOM,
        }

    def _current_f100(self) -> tuple[int | None, int | None]:
        """(high, low) of the current target in deg F x 100, None if unset."""
        ack = self.last_target_ack
        if ack is None:
            return None, None
        high = ack.high_f100 if ack.mode & MODE_HIGH else None
        low = ack.low_f100 if ack.mode & MODE_LOW else None
        return high, low

    async def async_start_cook(
        self,
        mode: int,
        high: float | None,
        low: float | None,
        *,
        pre_alarm_f: int = 0,
        doneness: int = DONENESS_NONE,
        food: int = FOOD_CUSTOM,
        high_f100: int | None = None,
        oven_temperature: float | None = None,
        food_key: str | None = None,
        doneness_key: str | None = None,
    ) -> None:
        """Start a new cook (service ``start_cook``).

        ``high_f100`` (deg F x 100) wins over ``high`` (deg C): presets are
        sent with the app's exact deg F value. The acked target starts a
        new session, even while one runs. ``food_key``/``doneness_key``: a
        food of the integration's list, sent as custom (``food`` is the custom
        byte then); the session and the recent starts keep the key.
        """
        if mode != MODE_HIGH and pre_alarm_f:
            raise _validation_error("pre_alarm_not_in_range")
        if high_f100 is None and high is not None:
            high_f100 = celsius_to_f100(high)
        await self._async_cook(
            mode,
            high_f100,
            None if low is None else celsius_to_f100(low),
            pre_alarm_f=pre_alarm_f,
            doneness=doneness,
            food=food,
            new_session=True,
            oven_temperature=oven_temperature,
            food_key=food_key if food_key != FOOD_CUSTOM_KEY else None,
            doneness_key=doneness_key if food_key != FOOD_CUSTOM_KEY else None,
        )
        # As the device took them (whole deg F), like update_cook.
        session = self.session
        target = high if mode & MODE_HIGH else None
        lower = low if mode & MODE_LOW else None
        if session is not None:
            target, lower = session.target, session.low
        pre_alarm = _pre_alarm_c(pre_alarm_f)
        if food == FOOD_CUSTOM and food_key in (None, FOOD_CUSTOM_KEY):
            self._remember_custom(mode, target, lower, pre_alarm, oven_temperature)
        if food_key is None:
            # The app's food (old food_index): its successor in the list.
            food_key = food_key_from_index(food_index_from_byte(food))
            doneness_index = doneness_index_from_byte(doneness)
            doneness_key = (
                DONENESS_KEYS[doneness_index]
                if doneness_index is not None
                and (index := food_index_from_byte(food)) is not None
                and has_doneness_choice(index)
                else None
            )
        self._remember_recent(
            food_key,
            migrate_doneness(food_key, doneness_key),
            mode,
            target,
            lower,
            pre_alarm,
            oven_temperature,
        )

    async def async_update_cook(
        self,
        mode: int | None = None,
        high: float | None = None,
        low: float | None = None,
        *,
        pre_alarm_f: int | None = None,
    ) -> None:
        """Change the running cook's settings (service ``update_cook``).

        Writes target, lower limit, mode and pre-alarm like start_cook (same
        frames), but no new session: start, curve, stall state and history
        stay, the ETA follows the new goal. The values are resolved with the
        command lock held (_update_values): a cook finished or replaced by a
        command queued before this one is not touched (no_session).
        """
        session = self.session
        if session is None:
            raise _validation_error("no_session")
        started = session.started
        sent: list[_Cook] = []

        def _values() -> _Cook:
            sent.append(self._update_values(started, mode, high, low, pre_alarm_f))
            return sent[-1]

        await self._async_cook_resolved(_values)
        session = self.session
        if sent and session is not None and sent[-1].food == FOOD_CUSTOM:
            # The custom settings follow (as sent: the device rounds to
            # whole deg F, the session has its answer).
            cook = sent[-1]
            self._remember_custom(
                cook.mode,
                session.target,
                session.low,
                _pre_alarm_c(cook.pre_alarm_f),
                session.oven_temperature,
            )

    def _update_values(
        self,
        started: datetime,
        mode: int | None,
        high: float | None,
        low: float | None,
        pre_alarm_f: int | None,
    ) -> _Cook:
        """Values of update_cook on the current state (command lock held).

        No mode: the running one, or range when a value of the other bound
        is given (like start_cook: target + low). A given value the mode does
        not use is refused, never dropped. Missing values keep the running
        ones: the device's (last ack, 0x24), else the session's (after a
        restart before the device has answered). Food and doneness stay.
        The pre-alarm exists in target mode only, as in the Inkbird app
        (INT11iCustomPresetActivity: lower limit and pre-alarm exclude each
        other): range and lower limit only send it off, a pre-alarm given
        with either is refused.
        """
        session = self.session
        if session is None or session.started != started:
            raise _validation_error("no_session")
        data = self.data
        if mode is None:
            mode = data.target_mode or session.mode
            if (low is not None and not mode & MODE_LOW) or (
                high is not None and not mode & MODE_HIGH
            ):
                mode = MODE_RANGE
        elif (high is not None and not mode & MODE_HIGH) or (
            low is not None and not mode & MODE_LOW
        ):
            raise _validation_error("value_not_in_mode")
        current_high, current_low = self._current_f100()
        high_f100 = (
            celsius_to_f100(high)
            if high is not None
            else current_high or self._last_high_f100 or _opt_f100(session.target)
        )
        low_f100 = (
            celsius_to_f100(low)
            if low is not None
            else current_low or self._last_low_f100 or _opt_f100(session.low)
        )
        if mode != MODE_HIGH and pre_alarm_f:
            raise _validation_error("pre_alarm_not_in_range")
        if mode != MODE_HIGH:
            pre_alarm_f = 0
        elif pre_alarm_f is None:
            pre_alarm_f = data.pre_alarm_f
        if pre_alarm_f is None:
            pre_alarm_f = pre_alarm_c_to_f(session.pre_alarm or 0)
        if data.target_mode and data.food is not None:
            food = data.food
            doneness = data.doneness if data.doneness is not None else DONENESS_NONE
        else:
            food = FOOD_CUSTOM if session.food_index is None else session.food_index + 1
            doneness = (
                DONENESS_NONE
                if session.doneness_index is None
                else DONENESS_BYTES[session.doneness_index]
            )
        return _Cook(
            mode,
            high_f100 if mode & MODE_HIGH else None,
            low_f100 if mode & MODE_LOW else None,
            pre_alarm_f,
            doneness,
            food,
        )

    async def async_set_target(self, celsius: float) -> None:
        """Set the high target; keeps a range and the other cook values."""
        _, low = self._current_f100()
        mode = MODE_RANGE if self.data.target_mode == MODE_RANGE else MODE_HIGH
        await self._async_cook(
            mode,
            celsius_to_f100(celsius),
            low if mode == MODE_RANGE else None,
            **self._current_extras(),
        )

    async def async_set_low(self, celsius: float) -> None:
        """Set the lower limit: no target -> low alarm, target -> range."""
        high, _ = self._current_f100()
        mode = (
            MODE_RANGE if self.data.target_mode in (MODE_HIGH, MODE_RANGE) else MODE_LOW
        )
        await self._async_cook(
            mode,
            high if mode == MODE_RANGE else None,
            celsius_to_f100(celsius),
            **self._current_extras(),
        )

    async def async_set_alarm_mode(self, option: str) -> None:
        """Switch the alarm mode, reusing the last known temperatures."""
        mode = ALARM_MODES[option]
        if mode == MODE_NONE:
            await self.async_clear_target()
            return
        high, low = self._current_f100()
        await self._async_cook(
            mode,
            high if high is not None else self._last_high_f100,
            low if low is not None else self._last_low_f100,
            **self._current_extras(),
        )

    async def async_set_pre_alarm(self, pre_alarm_f: int) -> None:
        """Pre-alarm: re-sent with the running target, alone otherwise.

        Not with a range or a lower limit alone (as in the Inkbird app, see
        _update_values); "off" is always accepted.
        """
        if pre_alarm_f and self.data.target_mode in (MODE_RANGE, MODE_LOW):
            raise _validation_error("pre_alarm_not_in_range")
        if self.data.target_mode:
            high, low = self._current_f100()
            extras = self._current_extras() | {"pre_alarm_f": pre_alarm_f}
            await self._async_cook(self.data.target_mode, high, low, **extras)
            return
        await self._async_command([build_pre_alarm(pre_alarm_f, PROBE)], CMD_PRE_ALARM)

    async def async_clear_target(self) -> None:
        """Remove the probe's target."""
        self._failed_write = None

        def _arm() -> None:
            self._own_write = True

        try:
            await self._async_command(
                [build_clear_target(PROBE)], CMD_TARGET_ACK, before_write=_arm
            )
        finally:
            self._own_write = False

    # ------------------------------------------------------------ session

    async def async_load_session(self) -> None:
        """Restore the session (with its curve) and the cook history."""
        stored = await self._store.async_load()
        if stored and isinstance(stored.get("session"), dict):
            self.session = CookSession.from_dict(stored["session"])
            if self.session is not None:
                self.tracker.restore(self.session, stored)
                self._schedule_stale_check()
        history = await self._history_store.async_load()
        if history and isinstance(history.get("cooks"), list):
            self.cook_history = [c for c in history["cooks"] if isinstance(c, dict)]
        if history and isinstance(history.get("custom"), dict):
            self.custom_settings = _custom_from_data(history["custom"])
        stored_recent = await self._recent_store.async_load()
        if stored_recent and isinstance(stored_recent.get("recent"), list):
            self.recent = _recent_from_data(stored_recent["recent"])

    @property
    def session_progress(self) -> float | None:
        """Cook progress in percent (session.progress)."""
        return progress(self.session, self.data.temperature)

    @property
    def peak_rate(self) -> float | None:
        """Peak 10-minute rate of the session (deg C/s), None before."""
        return None if self.peak is None else self.peak.rate

    # Views of the tracker (diagnostics, tests).
    @property
    def curve(self) -> list[tuple[int, float]]:
        """Per-minute curve of the session."""
        return self.tracker.curve

    @property
    def peak(self) -> Peak | None:
        """Highest 10-minute rate after the rise (with its temperature)."""
        return self.tracker.peak

    @property
    def stalled(self) -> bool:
        """The cook is in a confirmed stall."""
        return self.tracker.stalled

    @property
    def stall_seen(self) -> bool:
        """A stall was confirmed in this cook."""
        return self.tracker.stall_seen

    @property
    def eta_stale(self) -> bool:
        """No current data: probe in the station or the newest reading
        older than ETA_STALE_AFTER (no new estimate)."""
        if self.probe_in_station:
            return True
        now = dt_util.utcnow().timestamp()
        return self.tracker.reading_age(now) > ETA_STALE_AFTER

    @property
    def session_eta(self) -> tuple[str, datetime | None, str | None] | None:
        """ETA state, finish and method (CookTracker.eta)."""
        return self.tracker.eta(
            self.session,
            dt_util.utcnow().timestamp(),
            station=self.probe_in_station,
        )

    @property
    def session_forecast(self) -> list[list[float]] | None:
        """Forecast curve of the estimate (CookTracker.forecast)."""
        return self.tracker.forecast(
            self.session,
            dt_util.utcnow().timestamp(),
            station=self.probe_in_station,
        )

    @callback
    def _cancel_stale_timer(self) -> None:
        if self._stale_unsub is not None:
            self._stale_unsub()
            self._stale_unsub = None

    @callback
    def _schedule_stale_check(self) -> None:
        """Refresh the entities when the ETA can change without a reading:
        the newest reading turns ETA_STALE_AFTER old or the held estimate
        ETA_HOLD old (one timer, re-armed for the next of them)."""
        if self._stale_unsub is not None or self.session is None:
            return
        delay = self.tracker.next_change(dt_util.utcnow().timestamp())
        if delay is None:
            return

        @callback
        def _check(_now: datetime) -> None:
            self._stale_unsub = None
            if self.session is None:
                return
            self.async_update_listeners()
            self._schedule_stale_check()

        self._stale_unsub = async_call_later(self.hass, delay + 1, _check)

    @property
    def probe_in_station(self) -> bool:
        """The probe sits in the station (charging bit of ff03)."""
        status = self.data.status
        return status is not None and status_bit(status, BIT_PROBE_CHARGING)

    @property
    def session_finish(self) -> datetime | None:
        """Estimated finish, only in ETA state ``estimate``."""
        eta = self.session_eta
        if eta is None or eta[0] != ETA_ESTIMATE:
            return None
        return eta[1]

    @callback
    def _add_reading(self, celsius: float) -> None:
        """A probe reading for the ETA, the curve and the session.

        Ignored while the probe sits in the station.
        """
        if self.probe_in_station:
            return
        session = self.session
        result = self.tracker.add_reading(session, dt_util.utcnow(), celsius)
        if session is None:
            return
        self._schedule_stale_check()
        if result.changes:
            # Start temperature only: written with the curve (delayed).
            self._set_session(
                session.with_(**result.changes),
                save_now="reached_at" in result.changes,
            )
        if result.point:
            self._store.async_delay_save(self._store_data, CURVE_SAVE_DELAY)
        if result.stall_event:
            _LOGGER.debug("%s: stall", self.address)
            for listener in list(self._alarm_listeners):
                listener(EVENT_STALL)
        if result.stall_changed:
            self.async_update_listeners()

    @callback
    def _store_data(self) -> dict[str, Any]:
        """Session store content: the session and the tracker's state."""
        session = self.session
        return {
            "session": None if session is None else session.as_dict(),
            **self.tracker.as_store(),
        }

    @callback
    def _session_from_ack(self, ack: TargetAck, *, own: bool = False) -> None:
        """Start, update or end the session from a target ack.

        No target ends it (cleared, or none after a reconnect). A target
        starts one when none runs or start_cook asked for a new one;
        A done cook (``reached_at``) whose goal changed to at least
        RESTART_GOAL_GAP above the temperature was re-started (Inkbird app):
        it ends and a new one starts. Not for ``own`` acks (answers to our
        own writes, a late answer to a failed one). A food change
        alone, or the same goal again (reconnect, resting meat cooled
        down), only updates it. Otherwise the running session follows the
        changed values and keeps its start.
        """
        if ack.mode == MODE_NONE:
            self._set_session(None)
            return
        values: dict[str, Any] = {
            "mode": ack.mode,
            "target": ack.target_celsius,
            "low": ack.low_celsius,
            "food_index": food_index_from_byte(ack.food),
            "doneness_index": doneness_index_from_byte(ack.doneness),
            # A food of the app (not custom) replaces the pick of the list;
            # custom keeps it (the integration sends its foods as custom).
            **(
                {}
                if food_index_from_byte(ack.food) in (None, FOOD_INDEX_CUSTOM)
                else {"food_key": None, "doneness_key": None}
            ),
            # Not known yet (0x24 not answered since the reconnect): the
            # session keeps its stored value; the 0x24 answer sets it.
            "pre_alarm": _pre_alarm_c(self.data.pre_alarm_f)
            if self.data.pre_alarm_f is not None or self.session is None
            else self.session.pre_alarm,
        }
        temperature = None if self.probe_in_station else self.data.temperature
        restarted = (
            not own
            and self.session is not None
            and self.session.reached_at is not None
            and (new_goal := goal(self.session.with_(**values))) is not None
            and new_goal != goal(self.session)
            and temperature is not None
            and temperature <= new_goal - RESTART_GOAL_GAP
        )
        if self.session is None or self._new_session_requested or restarted:
            self._new_session_requested = False
            oven, self._pending_oven_temperature = (
                self._pending_oven_temperature,
                None,
            )
            pending, self._pending_food = self._pending_food, None
            if pending is not None:
                values = {
                    **values,
                    "food_key": pending[0],
                    "doneness_key": pending[1],
                }
            self._set_session(
                CookSession(
                    started=dt_util.utcnow(),
                    start_temperature=temperature,
                    oven_temperature=oven,
                    **values,
                )
            )
            return
        session = self.session.with_(**values)
        new_goal, old_goal = goal(session), goal(self.session)
        if (
            session.reached_at is not None
            and new_goal is not None
            and (old_goal is None or new_goal > old_goal)
            and (temperature is None or temperature < new_goal)
        ):
            # Goal raised above the current temperature: not done any more.
            session = session.with_(reached_at=None)
        self._set_session(session)

    @callback
    def _set_session(
        self, session: CookSession | None, *, save_now: bool = True
    ) -> None:
        """Replace the session; the store is written now (start, end, oven,
        target, done) or, with ``save_now`` False, after CURVE_SAVE_DELAY."""
        if session == self.session:
            return
        old = self.session
        if old is not None and (session is None or session.started != old.started):
            self._end_session(old)
        if session is not None and (old is None or session.started != old.started):
            # New cook: readings of the old one say nothing about it.
            self.tracker.reset()
        elif (
            session is not None
            and old is not None
            and (
                goal(session) != goal(old)
                or session.oven_temperature != old.oven_temperature
            )
        ):
            # The held estimate and the median were for the old goal or oven
            # temperature (CookTracker.goal_changed).
            self.tracker.goal_changed(session)
        self.session = session
        if save_now:
            self.config_entry.async_create_task(
                self.hass,
                self._store.async_save(self._store_data()),
                f"{DOMAIN} save session",
            )
        else:
            self._store.async_delay_save(self._store_data, CURVE_SAVE_DELAY)
        self.async_update_listeners()

    @callback
    def _end_session(self, session: CookSession) -> None:
        """Store the finished cook in the history, reset the curve and stall."""
        # The minute in progress belongs to this cook.
        tracker = self.tracker
        tracker.flush_minute()
        last = tracker.last_reading
        record = history_record(
            session,
            tracker.curve,
            ended=dt_util.utcnow()
            if last is None
            else dt_util.utc_from_timestamp(last[0]),
            last_temperature=self.data.temperature if last is None else last[1],
            stall_seen=tracker.stall_seen,
        )
        tracker.reset()
        self._cancel_stale_timer()
        if record is None:
            return
        history = append_history(self.cook_history, record)
        if history is self.cook_history:
            return  # this cook is in the history already
        self.cook_history = history
        self.config_entry.async_create_task(
            self.hass,
            self._history_store.async_save(self._history_data()),
            f"{DOMAIN} save cook history",
        )

    @callback
    def _history_data(self) -> dict[str, Any]:
        """History store content: the finished cooks and the custom
        settings."""
        return {"cooks": self.cook_history, "custom": self.custom_settings}

    @callback
    def _remember_recent(
        self,
        food_key: str | None,
        doneness_key: str | None,
        mode: int,
        target: float | None,
        low: float | None,
        pre_alarm: int | None,
        oven_temperature: float | None,
    ) -> None:
        """Put a start_cook call at the front of the recent starts.

        Same settings as an earlier start move to the front (new time, no
        duplicate); the list keeps RECENT_MAX entries. Foods outside the
        list are not kept.
        """
        if food_key is None:
            return
        custom = food_key == FOOD_CUSTOM_KEY
        item: dict[str, Any] = {
            "food": food_key,
            "doneness": None if custom else doneness_key,
            "custom": {
                "mode": _CUSTOM_MODES.get(mode, "target"),
                "target": None if target is None else round(target, 1),
                "low": None if low is None else round(low, 1),
                "pre_alarm": pre_alarm if mode == MODE_HIGH and pre_alarm else 0,
            }
            if custom
            else None,
            "oven_temperature": oven_temperature or None,
        }
        same = [i for i in self.recent if _recent_same(i, item)]
        item["at"] = dt_util.utcnow().isoformat()
        self.recent = [
            item,
            *(i for i in self.recent if i not in same),
        ][:RECENT_MAX]
        self.config_entry.async_create_task(
            self.hass,
            self._recent_store.async_save({"recent": self.recent}),
            f"{DOMAIN} save recent starts",
        )
        async_dispatcher_send(
            self.hass, recent_signal(self.config_entry.entry_id), list(self.recent)
        )

    @callback
    def _remember_custom(
        self,
        mode: int,
        target: float | None,
        low: float | None,
        pre_alarm: int | None,
        oven_temperature: float | None,
    ) -> None:
        """Store the custom settings of a cook (start_cook / update_cook with
        the custom food): mode, target, lower limit, pre-alarm (deg C option,
        target mode only) and oven temperature, all deg C."""
        settings = {
            "mode": _CUSTOM_MODES.get(mode, "target"),
            "target": None if target is None else round(target, 1),
            "low": None if low is None else round(low, 1),
            "pre_alarm": pre_alarm if mode == MODE_HIGH and pre_alarm else 0,
            "oven_temperature": oven_temperature,
        }
        if settings == self.custom_settings:
            return
        self.custom_settings = settings
        self.config_entry.async_create_task(
            self.hass,
            self._history_store.async_save(self._history_data()),
            f"{DOMAIN} save custom settings",
        )

    @callback
    def async_set_oven_temperature(self, celsius: float | None) -> None:
        """Oven temperature of the running session.

        0 or None clears it (the ETA goes back to the straight line);
        OVEN_MIN_C to OVEN_MAX_C deg C sets it, anything else is refused.
        """
        if self.session is None:
            raise _validation_error("no_session")
        if celsius and not OVEN_MIN_C <= celsius <= OVEN_MAX_C:
            raise _validation_error(
                "oven_out_of_range",
                {
                    "min": f"{OVEN_MIN_C} °C",
                    "max": f"{OVEN_MAX_C} °C",
                    "clear": "0 °C",
                },
            )
        self._set_session(self.session.with_(oven_temperature=celsius or None))

    # ------------------------------------------------------------ timer

    async def async_start_timer(self, countdown: bool) -> None:
        """Start a timer of ``timer_minutes``; confirmed by re-querying 0x26."""
        now = time.time_ns() // 1_000_000_000
        timer = build_timer(countdown, now, now + self.timer_minutes * 60, PROBE)
        await self._async_command([timer, QUERY_TIMER], CMD_TIMER)

    async def async_reset_timer(self) -> None:
        """Reset the timer; confirmed by re-querying 0x26."""
        await self._async_command([RESET_TIMER, QUERY_TIMER], CMD_TIMER)

    async def async_acknowledge_alarm(self) -> None:
        """Acknowledge the active alarms (no answer; ff03 shows the result)."""
        status = self.data.status
        frames = ack_frames(status)
        if status is not None and status_bit(status, BIT_TIMER_ALARM):
            # The timer acknowledge is a reset: refresh the timer state.
            await self._async_command([frames, QUERY_TIMER], CMD_TIMER)
            return
        await self._async_command([frames], None)

    # ------------------------------------------------------------ settings

    async def async_set_unit(self, fahrenheit: bool) -> None:
        """Display unit; confirmed by re-querying 0x04."""
        await self._async_command([build_unit(fahrenheit), QUERY_UNIT], CMD_UNIT)

    async def async_set_sound(self, on: bool) -> None:
        """Buzzer on/off; confirmed by re-querying 0x0c."""
        await self._async_command([build_sound(on), QUERY_SOUND], CMD_SOUND)

    async def async_set_display_off(self, seconds: int) -> None:
        """Display-off time; confirmed by re-querying 0x08."""
        await self._async_command(
            [build_display_off(seconds), QUERY_DISPLAY_OFF], CMD_DISPLAY_OFF
        )

    async def async_set_calibration(self, celsius: int) -> None:
        """Probe calibration in whole deg C; confirmed by re-querying 0x0a."""
        try:
            data = build_calibration(celsius, PROBE)
        except ValueError as err:
            raise _validation_error("out_of_range") from err
        await self._async_command([data, QUERY_CALIBRATION], CMD_CALIBRATION)

    async def async_set_name(self, name: str) -> None:
        """Device name; confirmed by re-querying 0x37."""
        if not name or len(name.encode()) > NAME_MAX_BYTES:
            raise _validation_error("name_too_long", {"max": str(NAME_MAX_BYTES)})
        await self._async_command([build_name(name), QUERY_NAME], CMD_NAME)


class _Cook(NamedTuple):
    """Values of one target write (build_cook)."""

    mode: int
    high_f100: int | None
    low_f100: int | None
    pre_alarm_f: int
    doneness: int
    food: int


def _cook_frame(cook: _Cook) -> bytes:
    """Validated target + pre-alarm frames of ``cook``.

    The pre-alarm is sent with a target alone only, every other mode sends
    it off (as the Inkbird app, INT11iCustomPresetActivity): one place for
    every path (number and select entities included).
    """
    if cook.mode & MODE_HIGH and cook.high_f100 is None:
        raise _validation_error("target_required")
    if cook.mode & MODE_LOW and cook.low_f100 is None:
        raise _validation_error("low_required")
    if (
        cook.mode == MODE_RANGE
        and cook.high_f100 is not None
        and cook.low_f100 is not None
        and cook.low_f100 >= cook.high_f100
    ):
        raise _validation_error("low_not_below_target")
    try:
        return build_cook(
            cook.mode,
            cook.high_f100 or 0,
            cook.low_f100 or 0,
            pre_alarm_f=cook.pre_alarm_f if cook.mode == MODE_HIGH else 0,
            doneness=cook.doneness,
            food=cook.food,
            probe=PROBE,
        )
    except ValueError as err:
        raise _validation_error("out_of_range") from err


def _opt_f100(celsius: float | None) -> int | None:
    return None if celsius is None else celsius_to_f100(celsius)


_CUSTOM_MODES = {MODE_HIGH: "target", MODE_RANGE: "range", MODE_LOW: "low"}


def _custom_from_data(data: dict[str, Any]) -> dict[str, Any] | None:
    """Stored custom settings; None for unusable data."""
    mode = data.get("mode")
    if mode not in _CUSTOM_MODES.values():
        return None
    out: dict[str, Any] = {"mode": mode}
    for key in ("target", "low", "oven_temperature"):
        value = data.get(key)
        out[key] = float(value) if isinstance(value, (int, float)) else None
    pre = data.get("pre_alarm")
    out["pre_alarm"] = (
        pre
        if isinstance(pre, int)
        and not isinstance(pre, bool)
        and 0 <= pre <= PRE_ALARM_MAX_C
        and mode == "target"
        else 0
    )
    return out


def _recent_same(a: dict[str, Any], b: dict[str, Any]) -> bool:
    """Same settings (everything but the time)."""
    return {k: v for k, v in a.items() if k != "at"} == {
        k: v for k, v in b.items() if k != "at"
    }


def _recent_from_data(data: list[Any]) -> list[dict[str, Any]]:
    """Stored recent starts; unusable items are dropped, an item of the
    Inkbird app's list becomes its successor (steak and beef -> beef steak,
    a doneness the food lacks -> the nearest one), duplicates fall away."""
    out: list[dict[str, Any]] = []
    for raw in data:
        if (
            not isinstance(raw, dict)
            or (food := migrate_food_key(raw.get("food"))) is None
        ):
            continue
        custom = raw.get("custom")
        if food == FOOD_CUSTOM_KEY:
            custom = _custom_from_data(custom) if isinstance(custom, dict) else None
            if custom is None:
                continue
            custom = {k: custom[k] for k in ("mode", "target", "low", "pre_alarm")}
        else:
            custom = None
        oven = raw.get("oven_temperature")
        item = {
            "food": food,
            "doneness": migrate_doneness(food, raw.get("doneness")),
            "custom": custom,
            "oven_temperature": float(oven)
            if isinstance(oven, (int, float)) and not isinstance(oven, bool)
            else None,
            "at": raw["at"] if isinstance(raw.get("at"), str) else "",
        }
        if not any(_recent_same(item, other) for other in out):
            out.append(item)
    return out[:RECENT_MAX]


def _pre_alarm_c(pre_alarm_f: int | None) -> int | None:
    """Pre-alarm deg F delta -> whole deg C (0 = off), None if not known."""
    return pre_alarm_f_to_c(pre_alarm_f)


def _any_bit(status: int, bits: tuple[int, ...]) -> bool:
    return any(status_bit(status, bit) for bit in bits)


def _validation_error(
    key: str, placeholders: dict[str, str] | None = None
) -> ServiceValidationError:
    return ServiceValidationError(
        translation_domain=DOMAIN,
        translation_key=key,
        translation_placeholders=placeholders,
    )


class _DeviceError(HomeAssistantError):
    """``fe`` error frame from the device."""

    def __init__(self, code: int) -> None:
        super().__init__(f"device error {code:02x}")
        self.code = code
