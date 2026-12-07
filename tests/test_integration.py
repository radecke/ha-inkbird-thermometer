"""Home Assistant level tests: config flow, setup, entities, commands."""

from __future__ import annotations

from collections.abc import Callable
import fnmatch
import json
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, patch

from bleak.exc import BleakError
import pytest

pytest.importorskip("pytest_homeassistant_custom_component")

from conftest import ADDR
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.inkbird_thermometer import coordinator as coord_mod
from custom_components.inkbird_thermometer.const import (
    CHAR_BATTERY,
    CHAR_COMMAND,
    CHAR_HISTORY,
    CHAR_STATUS,
    CHAR_TEMPERATURE,
    DOMAIN,
    SERVICE_UUID,
)
from custom_components.inkbird_thermometer.diagnostics import (
    async_get_config_entry_diagnostics,
)
from custom_components.inkbird_thermometer.protocol import split_frames
from homeassistant.components.bluetooth import BluetoothServiceInfoBleak
from homeassistant.config_entries import SOURCE_BLUETOOTH, SOURCE_USER
from homeassistant.const import STATE_UNAVAILABLE, STATE_UNKNOWN
from homeassistant.core import HomeAssistant
from homeassistant.data_entry_flow import FlowResultType
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError
from homeassistant.helpers import device_registry as dr, entity_registry as er

TEMP = "sensor.int_11i_b_temperature"
PROBE_BAT = "sensor.int_11i_b_probe_battery"
STATION_BAT = "sensor.int_11i_b_station_battery"
TARGET = "number.int_11i_b_target_temperature"
CLEAR = "button.int_11i_b_clear_target"
CONNECTED = "binary_sensor.int_11i_b_connected"

LOW = "number.int_11i_b_lower_limit"
TIMER_DURATION = "number.int_11i_b_timer_duration"
CALIBRATION = "number.int_11i_b_calibration"
ALARM_MODE = "select.int_11i_b_alarm_mode"
PRE_ALARM = "number.int_11i_b_pre_alarm"
UNIT = "select.int_11i_b_display_unit"
DISPLAY_OFF = "select.int_11i_b_display_off_after"
SOUND = "switch.int_11i_b_sound"
NAME = "text.int_11i_b_device_name"
START_DOWN = "button.int_11i_b_start_countdown"
START_UP = "button.int_11i_b_start_count_up"
RESET = "button.int_11i_b_reset_timer"
MUTE = "button.int_11i_b_mute_alarm"
TIMER_END = "sensor.int_11i_b_timer_end"
PROBE_SIGNAL = "sensor.int_11i_b_probe_signal"
ALARM_EVENT = "event.int_11i_b_alarm"
PROBE_CONNECTED = "binary_sensor.int_11i_b_probe_connected"
TARGET_REACHED = "binary_sensor.int_11i_b_target_reached"
OVER_TEMP = "binary_sensor.int_11i_b_over_temperature"
TIMER_RUNNING = "binary_sensor.int_11i_b_timer_running"
STATUS_BINARY_SENSORS = [
    PROBE_CONNECTED,
    "binary_sensor.int_11i_b_probe_charging",
    "binary_sensor.int_11i_b_station_charging",
    TARGET_REACHED,
    "binary_sensor.int_11i_b_too_cold",
    OVER_TEMP,
    "binary_sensor.int_11i_b_pre_alarm_active",
    "binary_sensor.int_11i_b_probe_battery_alarm",
    "binary_sensor.int_11i_b_timer_alarm",
    TIMER_RUNNING,
]

# Status sensors that are disabled by default (everything else is enabled).
DISABLED_BY_DEFAULT = [
    PROBE_CONNECTED,
    "binary_sensor.int_11i_b_probe_charging",
    "binary_sensor.int_11i_b_station_charging",
]

# ff03 samples from the device (before / after authentication).
STATUS_BEFORE_AUTH = "0110c00400000000000000"
STATUS_AUTHENTICATED = "0110400500000000000000"
# ff04 sample (BLE capture 2026-11-22).
HISTORY = bytes.fromhex(
    "2e00e9ac026bfe7ffe7ffe7ffe7ffe7ffe7ffe7ffe7ffe7f45220d20fe7f1420f321fe7ffe7f"
    "fe7ffe7ffe7ffe7ffe7f651f4c1f000000000000"
)
# 0x15 answer from the BLE capture.
DEVICE_INFO_FRAME = bytes.fromhex(
    "4c1542000038c1a4a400000156312e312e34e600000000004276312e312e34e2" + "00" * 45
)
NOW = 0x6B02B210  # seconds of MILLIS

CHALLENGE = bytes.fromhex("00e2c2dbec34")
# Clock of the auth test vector (protocol tests), so the response is known.
MILLIS = 0x6B02B210 * 1000 + 801
AUTH_RESPONSE = bytes.fromhex("08fc210310b2026b58")
# Time sync + INT11iHomeModel.getInitData, one write each.
INIT_WRITES = [
    bytes.fromhex(h)
    for h in (
        "071910b2026b2103",
        "0104",
        "020201",
        "0108",
        "020aff",
        "010c",
        "0111",
        "0115",
        "0124",
        "022601",
        "023701",
    )
]
CUSTOM_UUID = "00010203-0405-0607-0809-0a0b0c0d2b12"


def service_info(
    name: str, uuids: list[str] | None = None, address: str = ADDR
) -> BluetoothServiceInfoBleak:
    return BluetoothServiceInfoBleak(
        name=name,
        address=address,
        rssi=-60,
        manufacturer_data={},
        service_data={},
        service_uuids=uuids if uuids is not None else [SERVICE_UUID],
        source="local",
        device=None,
        advertisement=None,
        connectable=True,
        time=0,
        tx_power=None,
    )


class FakeChar:
    def __init__(self, uuid: str, properties: list[str]) -> None:
        self.uuid = uuid
        self.properties = properties


class FakeService:
    def __init__(self, uuid: str, chars: list[FakeChar]) -> None:
        self.uuid = uuid
        self.characteristics = chars


class FakeDevice:
    """Plays the thermometer on the command channel.

    Answers like the real device where observed (auth, 0x01 -> 0x02 + 0x24,
    all init queries); setters other than 0x01/0x23 get no echo, so the
    integration has to re-query.
    """

    def __init__(self, coordinator: coord_mod.InkbirdCoordinator) -> None:
        self.coord = coordinator
        self.authenticated = False
        self.reject_auth = False
        self.answer = True
        self.refuse: set[int] = set()  # commands answered with 02 fe 01
        self.written: list[bytes] = []
        self.on_write: Callable[[bytes], None] | None = None
        # Device state (values from the BLE capture of 2026-11-22).
        self.target = bytes.fromhex("0100000000000000")
        self.pre_alarm = 0
        self.unit = 0x43
        self.display_off = 120
        self.calibration = 0
        self.sound = 0x5A
        self.name = b"Thermometer"
        self.timer = bytes.fromhex("010000000000000000")
        self.acks: list[int] = []

    def notify(self, data: str | bytes) -> None:
        raw = bytes.fromhex(data) if isinstance(data, str) else data
        self.coord.handle_notification(CHAR_COMMAND, raw)

    def write(self, data: bytes) -> None:
        self.written.append(data)
        if not self.answer:
            return
        if data == bytes.fromhex("01fb"):
            self.notify(b"\x07\xfb" + CHALLENGE)
        elif data[1] == 0xFC:
            ok = not self.reject_auth and data == AUTH_RESPONSE
            self.authenticated = ok
            self.notify("02fc00" if ok else "02fc01")
        elif not self.authenticated:
            self.notify("02fe03" * 2)
        else:
            out = b"".join(self._answer(f) for f in split_frames(data))
            if out:
                self.notify(out)

    def _answer(self, frame) -> bytes:
        cmd, p = frame.cmd, frame.payload
        if cmd in self.refuse:
            return bytes.fromhex("02fe01")
        if cmd == 0x01:
            self.target = p
            return b"\x09\x02" + p
        if cmd == 0x23:
            self.pre_alarm = p[1]
            return self._pre_alarm()
        if cmd == 0x24:
            return self._pre_alarm()
        if cmd == 0x19:
            return b"\x05\x20" + p[:4]
        if cmd == 0x02:
            return b"\x09\x02" + self.target
        if cmd == 0x03:
            self.unit = p[0]
        elif cmd == 0x04:
            return bytes((2, 0x04, self.unit))
        elif cmd == 0x07:
            self.display_off = int.from_bytes(p, "little")
        elif cmd == 0x08:
            return b"\x03\x08" + self.display_off.to_bytes(2, "little")
        elif cmd == 0x09:
            self.calibration = int.from_bytes(p[1:3], "little", signed=True)
        elif cmd == 0x0A:
            value = self.calibration.to_bytes(2, "little", signed=True)
            return b"\x0d\x0a\x01" + value + bytes.fromhex("00b8fd84003ed90000")
        elif cmd == 0x0B:
            self.sound = p[0]
        elif cmd == 0x0C:
            return bytes((2, 0x0C, self.sound))
        elif cmd == 0x11:
            return bytes.fromhex("0411010101")
        elif cmd == 0x15:
            return DEVICE_INFO_FRAME
        elif cmd == 0x25:
            self.timer = p
        elif cmd == 0x26:
            return b"\x0a\x26" + self.timer
        elif cmd == 0x27:
            self.timer = bytes.fromhex("010000000000000000")
            self.acks.append(cmd)
        elif cmd == 0x36:
            self.name = p[1:]
        elif cmd == 0x37:
            return bytes((len(self.name) + 2, 0x37, 0x01)) + self.name
        elif cmd in (0x0D, 0x29, 0x35):
            self.acks.append(cmd)
        return b""

    def _pre_alarm(self) -> bytes:
        return bytes((6, 0x24, 0x0F, self.pre_alarm, 0x01, 0x00, 0x66))


class FakeClient:
    is_connected = True

    def __init__(self, device: FakeDevice | None = None) -> None:
        self.device = device
        self.notified: list[str] = []
        self.fail_notify: set[str] = set()
        self.services = [
            FakeService(
                "00001800-0000-1000-8000-00805f9b34fb",
                # Like the real device: 2a00 claims notify but rejects it.
                [FakeChar("00002a00-0000-1000-8000-00805f9b34fb", ["read", "notify"])],
            ),
            FakeService(
                "0000ff00-0000-1000-8000-00805f9b34fb",
                [
                    FakeChar(CHAR_TEMPERATURE, ["read", "notify"]),
                    FakeChar(
                        CHAR_COMMAND, ["read", "notify", "write-without-response"]
                    ),
                    FakeChar(
                        "0000ff03-0000-1000-8000-00805f9b34fb", ["read", "notify"]
                    ),
                    FakeChar(
                        "0000ff04-0000-1000-8000-00805f9b34fb", ["read", "notify"]
                    ),
                    FakeChar(
                        "0000ff05-0000-1000-8000-00805f9b34fb", ["read", "notify"]
                    ),
                    FakeChar(
                        "0000ff06-0000-1000-8000-00805f9b34fb", ["read", "notify"]
                    ),
                    FakeChar(CUSTOM_UUID, ["read", "notify"]),
                ],
            ),
            FakeService(
                "0000180f-0000-1000-8000-00805f9b34fb",
                [
                    FakeChar(CHAR_BATTERY, ["read", "notify"]),
                    FakeChar("00002a29-0000-1000-8000-00805f9b34fb", ["read"]),
                ],
            ),
        ]
        self.handlers: dict[str, Callable[[Any, bytearray], None]] = {}

    async def start_notify(self, char: FakeChar, handler) -> None:
        if char.uuid.startswith("00002a00") or char.uuid in self.fail_notify:
            raise BleakError(f"Characteristic {char.uuid} does not support notify")
        self.notified.append(char.uuid)
        self.handlers[char.uuid] = handler

    async def read_gatt_char(self, uuid: str) -> bytearray:
        data = {
            CHAR_BATTERY: b"\x64\x50",
            CHAR_STATUS: bytes.fromhex(STATUS_AUTHENTICATED),
            CHAR_HISTORY: HISTORY,
        }[uuid]
        return bytearray(data)

    async def write_gatt_char(self, uuid: str, data: bytes, response: bool) -> None:
        assert uuid == CHAR_COMMAND
        assert response is False  # ff02 is write-without-response
        assert self.device is not None
        self.device.write(bytes(data))

    async def disconnect(self) -> None:
        self.is_connected = False


@pytest.fixture
def clock():
    with patch.object(coord_mod.time, "time_ns", return_value=MILLIS * 1_000_000):
        yield


async def _setup(
    hass: HomeAssistant, entry: MockConfigEntry
) -> coord_mod.InkbirdCoordinator:
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    return entry.runtime_data


async def _setup_with_status_sensors(
    hass: HomeAssistant, entry: MockConfigEntry
) -> coord_mod.InkbirdCoordinator:
    """Set up, enable the status sensors that are off by default, reload."""
    await _setup(hass, entry)
    registry = er.async_get(hass)
    for entity_id in DISABLED_BY_DEFAULT:
        registry.async_update_entity(entity_id, disabled_by=None)
    assert await hass.config_entries.async_reload(entry.entry_id)
    await hass.async_block_till_done()
    return entry.runtime_data


def _attach(
    coord: coord_mod.InkbirdCoordinator, initialized: bool = True
) -> tuple[FakeClient, FakeDevice]:
    """Connected fake; ``initialized`` skips the init queries."""
    device = FakeDevice(coord)
    client = FakeClient(device)
    coord._client = client
    coord._initialized = initialized
    return client, device


def _state(hass: HomeAssistant, entity_id: str) -> str:
    state = hass.states.get(entity_id)
    assert state is not None, entity_id
    return state.state


# ------------------------------------------------------------ config flow


async def test_bluetooth_discovery_creates_entry(hass: HomeAssistant, bt_deps) -> None:
    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": SOURCE_BLUETOOTH}, data=service_info("INT-11I-B")
    )
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "bluetooth_confirm"
    with patch(f"custom_components.{DOMAIN}.async_setup_entry", return_value=True):
        result = await hass.config_entries.flow.async_configure(result["flow_id"], {})
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["title"] == "INT-11I-B"
    assert result["data"] == {"address": ADDR, "model": "INT-11I-B"}
    assert result["result"].unique_id == ADDR


@pytest.mark.parametrize("name", ["INT-11I-B-P", "ISVT-11-B"])
async def test_bluetooth_discovery_untested_models(
    hass: HomeAssistant, bt_deps, name: str
) -> None:
    """Same protocol per the Inkbird app; the model comes from the name."""
    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": SOURCE_BLUETOOTH}, data=service_info(name)
    )
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "bluetooth_confirm"
    with patch(f"custom_components.{DOMAIN}.async_setup_entry", return_value=True):
        result = await hass.config_entries.flow.async_configure(result["flow_id"], {})
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["title"] == name
    assert result["data"] == {"address": ADDR, "model": name}


def test_manifest_matches_all_models() -> None:
    manifest = json.loads(
        (
            Path(__file__).resolve().parents[1]
            / f"custom_components/{DOMAIN}/manifest.json"
        ).read_text()
    )
    names = [m["local_name"] for m in manifest["bluetooth"]]
    for model in ("INT-11I-B", "INT-11I-B-P", "ISVT-11-B"):
        assert any(fnmatch.fnmatchcase(model, pattern) for pattern in names), model
    assert not any(fnmatch.fnmatchcase("IBS-TH2", pattern) for pattern in names)


async def test_device_model_from_entry(hass: HomeAssistant, bt_deps, no_ble) -> None:
    """Model: from the entry data, else from the title, else INT-11I-B."""
    models = {}
    for i, (title, data) in enumerate(
        [
            ("ISVT-11-B", {"model": "ISVT-11-B"}),
            ("INT-11I-B-P", {}),  # entry made before the model was stored
            ("INKBIRD", {}),
        ]
    ):
        address = f"A4:C1:38:00:00:1{i}"
        entry = MockConfigEntry(
            domain=DOMAIN,
            data={"address": address, **data},
            title=title,
            unique_id=address,
        )
        entry.add_to_hass(hass)
        assert await hass.config_entries.async_setup(entry.entry_id)
        await hass.async_block_till_done()
        (device,) = dr.async_entries_for_config_entry(
            dr.async_get(hass), entry.entry_id
        )
        models[title] = (device.model, device.name)
    assert models == {
        "ISVT-11-B": ("ISVT-11-B", "ISVT-11-B"),
        "INT-11I-B-P": ("INT-11I-B-P", "INT-11I-B-P"),
        "INKBIRD": ("INT-11I-B", "INKBIRD"),
    }


@pytest.mark.parametrize(
    ("name", "uuids"), [("INKBIRD", []), ("IBS-TH2", [SERVICE_UUID])]
)
async def test_bluetooth_discovery_not_supported(
    hass: HomeAssistant, bt_deps, name: str, uuids: list[str]
) -> None:
    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": SOURCE_BLUETOOTH}, data=service_info(name, uuids)
    )
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "not_supported"


async def test_bluetooth_discovery_already_configured(
    hass: HomeAssistant, entry
) -> None:
    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": SOURCE_BLUETOOTH}, data=service_info("INT-11I-B")
    )
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "already_configured"


async def test_user_step_picks_discovered_device(hass: HomeAssistant, bt_deps) -> None:
    infos = [
        service_info("INKBIRD"),  # generic name + ff00: supported
        service_info("Other", [SERVICE_UUID], "11:22:33:44:55:66"),
        service_info("INT-11I-B-P", [], "11:22:33:44:55:77"),
        service_info("ISVT-11-B", [], "11:22:33:44:55:88"),
    ]
    with patch(
        f"custom_components.{DOMAIN}.config_flow.async_discovered_service_info",
        return_value=infos,
    ):
        result = await hass.config_entries.flow.async_init(
            DOMAIN, context={"source": SOURCE_USER}
        )
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "user"
    offered = result["data_schema"].schema["address"].container
    assert set(offered) == {ADDR, "11:22:33:44:55:77", "11:22:33:44:55:88"}
    with patch(f"custom_components.{DOMAIN}.async_setup_entry", return_value=True):
        result = await hass.config_entries.flow.async_configure(
            result["flow_id"], {"address": ADDR}
        )
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["title"] == "INKBIRD"
    assert result["data"] == {"address": ADDR}  # model unknown from the name


async def test_user_step_no_devices(hass: HomeAssistant, bt_deps) -> None:
    with patch(
        f"custom_components.{DOMAIN}.config_flow.async_discovered_service_info",
        return_value=[],
    ):
        result = await hass.config_entries.flow.async_init(
            DOMAIN, context={"source": SOURCE_USER}
        )
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "no_devices_found"


# ------------------------------------------------------------ entities


async def test_entities_unavailable_until_connected(
    hass: HomeAssistant, entry, no_ble
) -> None:
    await _setup(hass, entry)
    for entity_id in (TEMP, PROBE_BAT, STATION_BAT, TARGET, CLEAR):
        assert _state(hass, entity_id) == STATE_UNAVAILABLE
    assert _state(hass, CONNECTED) == "off"


async def test_notifications_update_sensors_and_disconnect(
    hass: HomeAssistant, entry, no_ble
) -> None:
    coord = await _setup(hass, entry)
    client, _ = _attach(coord)
    coord.handle_notification(CHAR_TEMPERATURE, bytes.fromhex("4c1f00"))
    coord.handle_notification(CHAR_BATTERY, bytes.fromhex("6450"))
    await hass.async_block_till_done()
    assert float(_state(hass, TEMP)) == pytest.approx(26.73)
    # Probe in the station: no-value marker -> no temperature, not 164.3.
    coord.handle_notification(CHAR_TEMPERATURE, bytes.fromhex("fe7f1b"))
    await hass.async_block_till_done()
    assert _state(hass, TEMP) == STATE_UNKNOWN
    coord.handle_notification(CHAR_TEMPERATURE, bytes.fromhex("4c1f00"))
    await hass.async_block_till_done()
    assert float(_state(hass, TEMP)) == pytest.approx(26.73)
    assert _state(hass, STATION_BAT) == "100"
    assert _state(hass, PROBE_BAT) == "80"
    assert _state(hass, TARGET) == STATE_UNKNOWN
    assert _state(hass, CONNECTED) == "off"  # not authenticated yet

    coord._async_handle_disconnect(client)
    await hass.async_block_till_done()
    for entity_id in (TEMP, PROBE_BAT, STATION_BAT, TARGET):
        assert _state(hass, entity_id) == STATE_UNAVAILABLE
    assert coord.data.temperature is None  # no stale value after reconnect


async def test_set_target_authenticates_and_follows_ack(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    coord = await _setup(hass, entry)
    _, device = _attach(coord)
    await hass.services.async_call(
        "number", "set_value", {"entity_id": TARGET, "value": 30}, blocking=True
    )
    assert device.written == [
        bytes.fromhex("01fb"),
        AUTH_RESPONSE,
        bytes.fromhex("090101109821e02e001b0423010000"),
    ]
    assert _state(hass, TARGET) == "30.0"
    assert _state(hass, CONNECTED) == "on"

    # Second command: already authenticated, no handshake.
    await hass.services.async_call(
        "number", "set_value", {"entity_id": TARGET, "value": 50}, blocking=True
    )
    assert device.written[3:] == [bytes.fromhex("09010110a82fe02e001b0423010000")]
    assert _state(hass, TARGET) == "50.0"

    await hass.services.async_call(
        "button", "press", {"entity_id": CLEAR}, blocking=True
    )
    assert device.written[4:] == [bytes.fromhex("090101000000000000000423010000")]
    assert _state(hass, TARGET) == STATE_UNKNOWN


async def test_not_authenticated_error_reauthenticates_once(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    coord = await _setup(hass, entry)
    _, device = _attach(coord)
    coord.authenticated = True  # stale belief: device lost the session
    await hass.services.async_call(
        "number", "set_value", {"entity_id": TARGET, "value": 30}, blocking=True
    )
    assert device.written == [
        bytes.fromhex("090101109821e02e001b0423010000"),
        bytes.fromhex("01fb"),
        AUTH_RESPONSE,
        bytes.fromhex("090101109821e02e001b0423010000"),
    ]
    assert coord.last_errors == [3, 3]
    assert _state(hass, TARGET) == "30.0"


async def test_auth_rejected_raises(hass: HomeAssistant, entry, no_ble, clock) -> None:
    coord = await _setup(hass, entry)
    _, device = _attach(coord)
    device.reject_auth = True
    with pytest.raises(HomeAssistantError, match="rejected"):
        await hass.services.async_call(
            "number", "set_value", {"entity_id": TARGET, "value": 30}, blocking=True
        )
    assert _state(hass, TARGET) == STATE_UNKNOWN


async def test_no_answer_times_out(hass: HomeAssistant, entry, no_ble) -> None:
    coord = await _setup(hass, entry)
    _, device = _attach(coord)
    device.answer = False
    with (
        patch.object(coord_mod, "RESPONSE_TIMEOUT", 0.01),
        pytest.raises(HomeAssistantError, match="did not answer"),
    ):
        await hass.services.async_call(
            "number", "set_value", {"entity_id": TARGET, "value": 30}, blocking=True
        )


async def test_command_while_disconnected_raises(
    hass: HomeAssistant, entry, no_ble
) -> None:
    coord = await _setup(hass, entry)
    with pytest.raises(HomeAssistantError):
        await coord.async_set_target(30)


async def test_connect_subscribes_all_then_authenticates(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    coord = await _setup(hass, entry)
    device = FakeDevice(coord)
    client = FakeClient(device)
    with (
        patch.object(
            coord_mod.bluetooth,
            "async_ble_device_from_address",
            return_value=object.__new__(type("BLEDevice", (), {"name": "INT-11I-B"})),
        ),
        patch.object(
            coord_mod, "establish_connection", AsyncMock(return_value=client)
        ) as establish,
    ):
        assert await coord._async_connect()
    await hass.async_block_till_done()
    assert establish.await_count == 1
    # Every notify characteristic, none without notify (2a29).
    assert sorted(client.notified) == sorted(
        [
            CHAR_TEMPERATURE,
            CHAR_COMMAND,
            *(f"0000ff0{i}-0000-1000-8000-00805f9b34fb" for i in range(3, 7)),
            CUSTOM_UUID,
            CHAR_BATTERY,
        ]
    )
    assert device.written == [bytes.fromhex("01fb"), AUTH_RESPONSE, *INIT_WRITES]
    assert _state(hass, CONNECTED) == "on"
    assert _state(hass, STATION_BAT) == "100"  # read once after connecting
    # Notifications reach the coordinator through the registered handlers.
    client.handlers[CHAR_TEMPERATURE](None, bytearray.fromhex("4c1f00"))
    await hass.async_block_till_done()
    assert float(_state(hass, TEMP)) == pytest.approx(26.73)


async def test_connect_failure_waits_for_advertisement(
    hass: HomeAssistant, entry, no_ble
) -> None:
    coord = await _setup(hass, entry)
    with (
        patch.object(
            coord_mod.bluetooth, "async_ble_device_from_address", return_value=None
        ),
        patch.object(coord_mod.bluetooth, "async_clear_advertisement_history") as clear,
    ):
        await coord._async_connect_task()
    assert clear.call_count == 1
    assert not coord.connected


async def test_diagnostics(hass: HomeAssistant, entry, no_ble, clock) -> None:
    coord = await _setup(hass, entry)
    _attach(coord)
    coord.handle_notification(CHAR_TEMPERATURE, bytes.fromhex("4c1f07"))
    coord.handle_notification("0000FF04-0000-1000-8000-00805F9B34FB", b"\x01\x02")
    await coord.async_set_target(30)
    diag = await async_get_config_entry_diagnostics(hass, entry)
    assert diag["entry"]["data"]["address"] == "**REDACTED**"
    assert diag["authenticated"] is True
    assert diag["temperature_unknown_byte"] == 7
    assert diag["data"]["target"] == 30.0
    assert diag["last_target_ack"]["high_f100"] == 8600
    assert diag["last_payloads"]["0000ff04-0000-1000-8000-00805f9b34fb"] == "0102"


async def test_unload(hass: HomeAssistant, entry, no_ble) -> None:
    coord = await _setup(hass, entry)
    client, _ = _attach(coord)
    assert await hass.config_entries.async_unload(entry.entry_id)
    await hass.async_block_till_done()
    assert client.is_connected is False
    assert not coord.connected


async def _connect_with(hass: HomeAssistant, coord, client) -> bool:
    with (
        patch.object(
            coord_mod.bluetooth,
            "async_ble_device_from_address",
            return_value=object.__new__(type("BLEDevice", (), {"name": "INT-11I-B"})),
        ),
        patch.object(coord_mod, "establish_connection", AsyncMock(return_value=client)),
    ):
        result = await coord._async_connect()
    await hass.async_block_till_done()
    return result


async def test_optional_subscription_failure_is_tolerated(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    coord = await _setup(hass, entry)
    device = FakeDevice(coord)
    client = FakeClient(device)
    client.fail_notify = {"0000ff05-0000-1000-8000-00805f9b34fb"}
    assert await _connect_with(hass, coord, client)
    assert "0000ff05-0000-1000-8000-00805f9b34fb" not in client.notified
    assert device.written == [bytes.fromhex("01fb"), AUTH_RESPONSE, *INIT_WRITES]
    assert _state(hass, CONNECTED) == "on"


async def test_command_channel_subscription_failure_aborts(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    coord = await _setup(hass, entry)
    client = FakeClient(FakeDevice(coord))
    client.fail_notify = {CHAR_COMMAND}
    assert not await _connect_with(hass, coord, client)
    assert _state(hass, CONNECTED) == "off"


# ------------------------------------------------------------ 0.2.0


async def _press(hass: HomeAssistant, entity_id: str) -> None:
    await hass.services.async_call(
        "button", "press", {"entity_id": entity_id}, blocking=True
    )


async def _select(hass: HomeAssistant, entity_id: str, option: str) -> None:
    await hass.services.async_call(
        "select",
        "select_option",
        {"entity_id": entity_id, "option": option},
        blocking=True,
    )


async def _set_number(hass: HomeAssistant, entity_id: str, value: float) -> None:
    await hass.services.async_call(
        "number", "set_value", {"entity_id": entity_id, "value": value}, blocking=True
    )


def _status(*bits: int) -> bytes:
    value = 0
    for bit in bits:
        value |= 1 << bit
    return value.to_bytes(11, "little")


async def test_connect_reads_device_state(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    coord = await _setup_with_status_sensors(hass, entry)
    device = FakeDevice(coord)
    device.target = bytes.fromhex("0110744074400a03")  # 165 deg F, as captured
    client = FakeClient(device)
    assert await _connect_with(hass, coord, client)
    assert _state(hass, TARGET) == "73.9"
    assert _state(hass, LOW) == STATE_UNKNOWN
    assert _state(hass, ALARM_MODE) == "target"
    assert _state(hass, PRE_ALARM) == "0"
    assert _state(hass, UNIT) == "celsius"
    assert _state(hass, DISPLAY_OFF) == "120"
    assert _state(hass, SOUND) == "on"
    assert _state(hass, CALIBRATION) == "0.0"
    assert _state(hass, NAME) == "Thermometer"
    assert _state(hass, TIMER_END) == STATE_UNKNOWN
    # ff03 read after the queries: probe connected, nothing else.
    assert _state(hass, PROBE_CONNECTED) == "on"
    for entity_id in STATUS_BINARY_SENSORS[1:]:
        assert _state(hass, entity_id) == "off", entity_id
    assert coord.data.probe_rssi == -30
    assert coord.data.doneness == 0x0A and coord.data.food == 0x03
    (device_entry,) = dr.async_entries_for_config_entry(
        dr.async_get(hass), entry.entry_id
    )
    assert device_entry.sw_version == "V1.1.4"
    # Probe signal: diagnostic and disabled by default.
    reg_entry = er.async_get(hass).async_get(PROBE_SIGNAL)
    assert reg_entry is not None and reg_entry.disabled_by is not None
    assert coord.time_sync_ack == NOW
    assert coord.history is not None and len(coord.history.samples) == 23


async def test_status_sensors_disabled_by_default(
    hass: HomeAssistant, entry, no_ble
) -> None:
    """Only the three rarely used status sensors start disabled."""
    await _setup(hass, entry)
    registry = er.async_get(hass)
    for entity_id in STATUS_BINARY_SENSORS:
        reg_entry = registry.async_get(entity_id)
        assert reg_entry is not None, entity_id
        if entity_id in DISABLED_BY_DEFAULT:
            assert reg_entry.disabled_by is er.RegistryEntryDisabler.INTEGRATION
            assert hass.states.get(entity_id) is None
        else:
            assert reg_entry.disabled_by is None, entity_id
            assert hass.states.get(entity_id) is not None
    connected = registry.async_get(CONNECTED)
    assert connected is not None and connected.disabled_by is None


async def test_init_tolerates_refused_and_missing_answers(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    coord = await _setup(hass, entry)
    device = FakeDevice(coord)
    device.refuse = {0x11, 0x0A}  # 02 fe 01, as the device does for 01 06
    with patch.object(coord_mod, "RESPONSE_TIMEOUT", 0.05):
        assert await _connect_with(hass, coord, FakeClient(device))
    assert _state(hass, CONNECTED) == "on"
    assert _state(hass, CALIBRATION) == STATE_UNKNOWN
    assert _state(hass, NAME) == "Thermometer"
    assert coord.last_errors == [1, 1]


async def test_first_command_initializes(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    coord = await _setup(hass, entry)
    _, device = _attach(coord, initialized=False)
    await _set_number(hass, TARGET, 30)
    assert device.written == [
        bytes.fromhex("01fb"),
        AUTH_RESPONSE,
        *INIT_WRITES,
        bytes.fromhex("090101109821e02e001b0423010000"),
    ]
    assert _state(hass, UNIT) == "celsius"


async def test_start_cook_service_modes(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    coord = await _setup(hass, entry)
    _, device = _attach(coord)
    target = {"device_id": _device_id(hass, entry)}

    # Range (no pre-alarm, as in the app): INT11iCustomPresetModel layout.
    await hass.services.async_call(
        DOMAIN,
        "start_cook",
        {**target, "target": 60, "low": 50},
        blocking=True,
    )
    assert device.written[-1] == bytes.fromhex("09010111b036a82f001b06230100000000")
    assert _state(hass, TARGET) == "60.0"
    assert _state(hass, LOW) == "50.0"
    assert _state(hass, ALARM_MODE) == "range"
    assert _state(hass, PRE_ALARM) == "0"

    # Target with food 2 (chicken) and doneness 3 (05); verified high layout.
    await hass.services.async_call(
        DOMAIN,
        "start_cook",
        {"entity_id": TARGET, "target": 74, "food_index": 2, "doneness": 3},
        blocking=True,
    )
    assert device.written[-1] == bytes.fromhex("090101107440e02e05030423010000")
    assert _state(hass, ALARM_MODE) == "target"
    assert _state(hass, LOW) == STATE_UNKNOWN
    assert _state(hass, PRE_ALARM) == "0"

    # Lower limit only.
    await hass.services.async_call(
        DOMAIN, "start_cook", {**target, "low": 50}, blocking=True
    )
    assert device.written[-1] == bytes.fromhex("090101010000a82f001b06230100000000")
    assert _state(hass, ALARM_MODE) == "low"
    assert _state(hass, TARGET) == STATE_UNKNOWN
    assert _state(hass, LOW) == "50.0"

    await hass.services.async_call(DOMAIN, "finish_cook", target, blocking=True)
    assert device.written[-1] == bytes.fromhex("090101000000000000000423010000")
    assert _state(hass, ALARM_MODE) == "off"


def _device_id(hass: HomeAssistant, entry: MockConfigEntry) -> str:
    (device_entry,) = dr.async_entries_for_config_entry(
        dr.async_get(hass), entry.entry_id
    )
    return device_entry.id


@pytest.mark.parametrize(
    ("data", "message"),
    [
        ({"target": 50, "low": 60}, "below the target"),
        ({"mode": "range", "target": 60}, "lower limit"),
        ({"mode": "target"}, "target temperature"),
    ],
)
async def test_start_cook_validation(
    hass: HomeAssistant, entry, no_ble, data: dict[str, Any], message: str
) -> None:
    coord = await _setup(hass, entry)
    _, device = _attach(coord)
    with pytest.raises(ServiceValidationError, match=message):
        await hass.services.async_call(
            DOMAIN, "start_cook", {"entity_id": TARGET, **data}, blocking=True
        )
    assert device.written == []


async def test_service_without_loaded_device(
    hass: HomeAssistant, entry, no_ble
) -> None:
    await _setup(hass, entry)
    with pytest.raises(ServiceValidationError, match="No loaded"):
        await hass.services.async_call(
            DOMAIN, "finish_cook", {"entity_id": "sensor.other"}, blocking=True
        )


async def test_low_number_and_alarm_mode_select(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    coord = await _setup(hass, entry)
    _, device = _attach(coord)
    await _set_number(hass, TARGET, 60)
    # A lower limit on a running target makes it a range.
    await _set_number(hass, LOW, 50)
    assert device.written[-1] == bytes.fromhex("09010111b036a82f001b06230100000000")
    assert _state(hass, ALARM_MODE) == "range"
    # Changing the target keeps the range.
    await _set_number(hass, TARGET, 62)
    assert device.written[-1][:10] == bytes.fromhex("090101114038a82f001b")
    await _select(hass, ALARM_MODE, "off")
    assert device.written[-1] == bytes.fromhex("090101000000000000000423010000")
    assert _state(hass, TARGET) == STATE_UNKNOWN
    # Back on: the last values are reused.
    await _select(hass, ALARM_MODE, "target")
    assert device.written[-1] == bytes.fromhex("090101104038e02e001b0423010000")
    await _select(hass, ALARM_MODE, "low")
    assert device.written[-1] == bytes.fromhex("090101010000a82f001b06230100000000")
    assert _state(hass, LOW) == "50.0"


async def test_alarm_mode_needs_known_temperatures(
    hass: HomeAssistant, entry, no_ble
) -> None:
    coord = await _setup(hass, entry)
    _attach(coord)
    with pytest.raises(ServiceValidationError, match="target temperature"):
        await _select(hass, ALARM_MODE, "range")


async def test_pre_alarm_number(hass: HomeAssistant, entry, no_ble, clock) -> None:
    coord = await _setup(hass, entry)
    _, device = _attach(coord)
    # Without a target: the pre-alarm frame alone, answered with 0x24.
    await _set_number(hass, PRE_ALARM, 20)
    assert device.written[-1] == bytes.fromhex("06230124000000")
    assert _state(hass, PRE_ALARM) == "20"
    # With a target: target and pre-alarm are sent again together.
    await _set_number(hass, TARGET, 60)
    assert device.written[-1] == bytes.fromhex("09010110b036e02e001b06230124000000")
    await _set_number(hass, PRE_ALARM, 0)
    assert device.written[-1] == bytes.fromhex("09010110b036e02e001b0423010000")
    assert _state(hass, PRE_ALARM) == "0"


async def test_timer(hass: HomeAssistant, entry, no_ble, clock) -> None:
    coord = await _setup(hass, entry)
    _, device = _attach(coord)
    assert _state(hass, TIMER_DURATION) == "60"
    await _press(hass, START_DOWN)
    end = NOW + 3600
    assert device.written[-2:] == [
        bytes.fromhex("0a2501") + NOW.to_bytes(4, "little") + end.to_bytes(4, "little"),
        bytes.fromhex("022601"),
    ]
    assert _state(hass, TIMER_END) == "2026-11-22T10:12:48+00:00"
    coord.handle_notification(CHAR_STATUS, _status(0, 31))
    await hass.async_block_till_done()
    assert _state(hass, TIMER_RUNNING) == "on"
    assert _state(hass, TIMER_END) == "2026-11-22T10:12:48+00:00"

    await _set_number(hass, TIMER_DURATION, 90)
    await _press(hass, START_UP)
    assert device.written[-2][:3] == bytes.fromhex("0a2581")
    assert device.written[-2][7:] == (NOW + 5400).to_bytes(4, "little")
    assert _state(hass, TIMER_END) == STATE_UNKNOWN  # counting up

    await _press(hass, RESET)
    assert device.written[-2:] == [bytes.fromhex("03270100"), bytes.fromhex("022601")]
    assert coord.data.timer is not None and coord.data.timer.end == 0


async def test_timer_duration_available_while_disconnected(
    hass: HomeAssistant, entry, no_ble
) -> None:
    await _setup(hass, entry)
    assert _state(hass, TIMER_DURATION) == "60"
    await _set_number(hass, TIMER_DURATION, 15)
    assert _state(hass, TIMER_DURATION) == "15"


async def test_mute_alarm(hass: HomeAssistant, entry, no_ble, clock) -> None:
    coord = await _setup(hass, entry)
    _, device = _attach(coord)
    # Nothing known: temperature acknowledge.
    await _press(hass, MUTE)
    assert device.written[-1] == bytes.fromhex("020d0f")
    coord.handle_notification(CHAR_STATUS, _status(0, 4, 9, 14, 27))
    await _press(hass, MUTE)
    assert device.written[-2:] == [
        bytes.fromhex("020d0f0327010003290f0002350f"),
        bytes.fromhex("022601"),
    ]
    assert device.acks == [0x0D, 0x0D, 0x27, 0x29, 0x35]


async def test_settings(hass: HomeAssistant, entry, no_ble, clock) -> None:
    coord = await _setup(hass, entry)
    _, device = _attach(coord)

    await _select(hass, UNIT, "fahrenheit")
    assert device.written[-2:] == [bytes.fromhex("020346"), bytes.fromhex("0104")]
    assert _state(hass, UNIT) == "fahrenheit"

    await hass.services.async_call(
        "switch", "turn_off", {"entity_id": SOUND}, blocking=True
    )
    assert device.written[-2:] == [bytes.fromhex("030b1101"), bytes.fromhex("010c")]
    assert _state(hass, SOUND) == "off"
    await hass.services.async_call(
        "switch", "turn_on", {"entity_id": SOUND}, blocking=True
    )
    assert device.written[-2] == bytes.fromhex("030b5a02")
    assert _state(hass, SOUND) == "on"

    await _select(hass, DISPLAY_OFF, "30")
    assert device.written[-2:] == [bytes.fromhex("03071e00"), bytes.fromhex("0108")]
    assert _state(hass, DISPLAY_OFF) == "30"

    await _set_number(hass, CALIBRATION, -2)
    assert device.written[-2:] == [
        bytes.fromhex("0e090198fe" + "00" * 10),
        bytes.fromhex("020aff"),
    ]
    assert _state(hass, CALIBRATION) == "-2.0"

    await hass.services.async_call(
        "text", "set_value", {"entity_id": NAME, "value": "Grill"}, blocking=True
    )
    assert device.written[-2:] == [
        bytes.fromhex("0736014772696c6c"),
        bytes.fromhex("023701"),
    ]
    assert _state(hass, NAME) == "Grill"
    with pytest.raises(ServiceValidationError, match="UTF-8"):
        await hass.services.async_call(
            "text", "set_value", {"entity_id": NAME, "value": "ä" * 15}, blocking=True
        )


async def test_setting_refused_raises(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    coord = await _setup(hass, entry)
    _, device = _attach(coord)
    # The re-query is refused: the state stays as the device reported it.
    device.refuse = {0x04}
    with pytest.raises(HomeAssistantError, match="error 01"):
        await _select(hass, UNIT, "fahrenheit")
    assert _state(hass, UNIT) == STATE_UNKNOWN


async def test_status_bits_and_alarm_events(hass: HomeAssistant, entry, no_ble) -> None:
    coord = await _setup_with_status_sensors(hass, entry)
    _attach(coord)
    coord.async_update_listeners()
    await hass.async_block_till_done()
    for entity_id in STATUS_BINARY_SENSORS:
        assert _state(hass, entity_id) == STATE_UNKNOWN
    # First value of the connection: baseline, no event even with bits set.
    coord.handle_notification(CHAR_STATUS, bytes.fromhex(STATUS_BEFORE_AUTH))
    coord.handle_notification(CHAR_STATUS, bytes.fromhex(STATUS_AUTHENTICATED))
    await hass.async_block_till_done()
    assert _state(hass, PROBE_CONNECTED) == "on"
    assert _state(hass, TARGET_REACHED) == "off"
    assert _state(hass, ALARM_EVENT) == STATE_UNKNOWN

    coord.handle_notification(CHAR_STATUS, _status(0, 4))
    await hass.async_block_till_done()
    assert _state(hass, TARGET_REACHED) == "on"
    state = hass.states.get(ALARM_EVENT)
    assert state is not None and state.attributes["event_type"] == "target_reached"

    # Bit 7 and bit 15 together: one over-temperature event.
    events: list[str] = []
    coord.async_add_alarm_listener(events.append)
    coord.handle_notification(CHAR_STATUS, _status(0, 4, 7, 15))
    coord.handle_notification(CHAR_STATUS, _status(0, 4, 15))
    coord.handle_notification(CHAR_STATUS, _status(0, 3, 9, 14, 27))
    await hass.async_block_till_done()
    assert _state(hass, OVER_TEMP) == "off"
    assert events == [
        "over_temperature",
        "too_cold",
        "pre_alarm",
        "timer_done",
        "probe_battery_low",
    ]
    state = hass.states.get(ALARM_EVENT)
    assert state is not None and state.attributes["event_type"] == "probe_battery_low"


async def test_frames_split_over_notifications(
    hass: HomeAssistant, entry, no_ble
) -> None:
    coord = await _setup(hass, entry)
    _attach(coord)
    data = bytes.fromhex("0204430d3701546865726d6f6d6574657203087800")
    coord.handle_notification(CHAR_COMMAND, data[:6])
    coord.handle_notification(CHAR_COMMAND, data[6:])
    await hass.async_block_till_done()
    assert coord.data.unit == "C"
    assert coord.data.name == "Thermometer"
    assert coord.data.display_off == 120
    # A stale incomplete rest is dropped when the next data is complete.
    coord.handle_notification(CHAR_COMMAND, bytes.fromhex("0d3701"))
    coord.handle_notification(CHAR_COMMAND, bytes.fromhex("020446"))
    assert coord.data.unit == "F"


async def test_diagnostics_0_2(hass: HomeAssistant, entry, no_ble, clock) -> None:
    coord = await _setup(hass, entry)
    assert await _connect_with(hass, coord, FakeClient(FakeDevice(coord)))
    diag = await async_get_config_entry_diagnostics(hass, entry)
    assert diag["device_info"]["firmware"] == "V1.1.4"
    assert diag["device_info"]["probe_firmware"] == "v1.1.4"
    assert diag["device_info"]["mac"] == "**REDACTED**"
    assert diag["device_info"]["probe_address"] == "**REDACTED**"
    assert diag["alarm_mode"] == {"mode": 1, "times": 1, "interval": 1}
    assert diag["status_bits_set"] == [0, 12, 22, 24, 26]
    assert diag["history"]["start"] == "2026-11-22T08:50:49+00:00"
    assert diag["history"]["samples_celsius"][-1] == 26.73
    assert diag["last_frames"]["37"] == "01" + b"Thermometer".hex()
