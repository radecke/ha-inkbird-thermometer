"""Connection, notification and session edge paths of the coordinator."""

from __future__ import annotations

import asyncio
import logging
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

from bleak.exc import BleakError
import pytest

pytest.importorskip("pytest_homeassistant_custom_component")

from conftest import ADDR
from test_integration import (
    CHAR_COMMAND,
    CHAR_STATUS,
    CHAR_TEMPERATURE,
    MILLIS,
    FakeClient,
    FakeDevice,
    _attach,
    _connect_with,
    _setup,
)
from test_session import T0, _session

from custom_components.inkbird_thermometer import coordinator as coord_mod
from custom_components.inkbird_thermometer.const import (
    CHAR_BATTERY,
    CHAR_HISTORY,
    OVEN_MAX_C,
)
from custom_components.inkbird_thermometer.protocol import BIT_PROBE_CHARGING
from custom_components.inkbird_thermometer.session import HISTORY_MIN_POINTS
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError

# The real method: the ``no_ble`` fixture replaces it on the class.
REAL_ASYNC_START = coord_mod.InkbirdCoordinator.async_start


@pytest.fixture
def clock():
    """The clock of the auth test vector (as in test_integration)."""
    with patch.object(coord_mod.time, "time_ns", return_value=MILLIS * 1_000_000):
        yield


def _ble_device():
    return object.__new__(type("BLEDevice", (), {"name": "INT-11I-B"}))


class _ReadFails(FakeClient):
    async def read_gatt_char(self, uuid: str) -> bytearray:
        if uuid == CHAR_BATTERY:
            raise BleakError("read failed")
        return await super().read_gatt_char(uuid)


class _DisconnectFails(FakeClient):
    async def disconnect(self) -> None:
        raise BleakError("already gone")


# ------------------------------------------------------------ connection


async def test_update_data_returns_the_pushed_data(
    hass: HomeAssistant, entry, no_ble
) -> None:
    coord = await _setup(hass, entry)
    assert await coord._async_update_data() is coord.data


@pytest.mark.parametrize(
    ("info", "now", "connects"),
    [
        (SimpleNamespace(time=100.0), 110.0, True),  # fresh advertisement
        (SimpleNamespace(time=100.0), 100.0 + 3600, False),  # old one
        (None, 110.0, False),  # none seen
    ],
)
async def test_start_listens_and_connects_only_on_a_fresh_advertisement(
    hass: HomeAssistant, entry, no_ble, info, now, connects
) -> None:
    coord = await _setup(hass, entry)
    cancel = MagicMock()
    with (
        patch.object(
            coord_mod.bluetooth, "async_register_callback", return_value=cancel
        ) as register,
        patch.object(coord_mod.bluetooth, "async_last_service_info", return_value=info),
        patch.object(coord_mod, "monotonic_time_coarse", return_value=now),
        patch.object(coord, "_schedule_connect") as schedule,
        patch.object(coord, "_clear_advertisement_history") as clear,
    ):
        assert REAL_ASYNC_START(coord) is cancel
    assert register.call_args.args[2]["address"] == ADDR
    assert schedule.called is connects
    assert clear.called is not connects


async def test_advertisement_connects_only_when_needed(
    hass: HomeAssistant, entry, no_ble
) -> None:
    coord = await _setup(hass, entry)
    info = SimpleNamespace(name="INT-11I-B", rssi=-60)
    with patch.object(coord, "_schedule_connect") as schedule:
        coord._async_on_advertisement(info, None)
        assert schedule.call_count == 1
        coord._connecting = True
        coord._async_on_advertisement(info, None)
        coord._connecting = False
        _attach(coord)
        coord._async_on_advertisement(info, None)
        assert schedule.call_count == 1


async def test_schedule_connect_runs_one_task_at_a_time(
    hass: HomeAssistant, entry, no_ble
) -> None:
    coord = await _setup(hass, entry)
    release = asyncio.Event()

    async def slow_connect() -> bool:
        await release.wait()
        return True

    with patch.object(coord, "_async_connect", AsyncMock(side_effect=slow_connect)) as c:
        coord._schedule_connect()
        assert coord._connecting
        coord._schedule_connect()  # one is under way
        release.set()
        await hass.async_block_till_done()
        assert c.await_count == 1
        assert not coord._connecting
        coord._unloading = True
        coord._schedule_connect()
        await hass.async_block_till_done()
        assert c.await_count == 1
        coord._unloading = False


async def test_unload_survives_a_failing_disconnect(
    hass: HomeAssistant, entry, no_ble, caplog
) -> None:
    caplog.set_level(logging.DEBUG, logger=coord_mod.__name__)
    coord = await _setup(hass, entry)
    coord._client = _DisconnectFails()
    assert await hass.config_entries.async_unload(entry.entry_id)
    assert "error during disconnect" in caplog.text
    assert not coord.connected


async def test_unload_during_connect_closes_the_new_link(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    coord = await _setup(hass, entry)
    client = FakeClient(FakeDevice(coord))
    client.disconnect = AsyncMock()

    async def establish(*args, **kwargs):
        coord._unloading = True
        return client

    with (
        patch.object(
            coord_mod.bluetooth, "async_ble_device_from_address", return_value=_ble_device()
        ),
        patch.object(coord_mod, "establish_connection", establish),
    ):
        assert await coord._async_connect()
    client.disconnect.assert_awaited_once()
    assert coord._client is None
    coord._unloading = False


async def test_failed_subscription_with_a_failing_disconnect(
    hass: HomeAssistant, entry, no_ble, clock, caplog
) -> None:
    caplog.set_level(logging.DEBUG, logger=coord_mod.__name__)
    coord = await _setup(hass, entry)
    client = _DisconnectFails(FakeDevice(coord))
    client.fail_notify = {CHAR_COMMAND}
    # The failing disconnect raises nothing: the attempt only returns False.
    assert not await _connect_with(hass, coord, client)
    assert coord._client is None
    assert not coord.connected
    assert "error during disconnect" in caplog.text
    assert not [
        r
        for r in caplog.records
        if r.name == coord_mod.__name__ and r.levelno >= logging.INFO
    ]


async def test_rejected_authentication_keeps_the_connection(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    coord = await _setup(hass, entry)
    device = FakeDevice(coord)
    device.reject_auth = True
    assert await _connect_with(hass, coord, FakeClient(device))
    assert coord.connected and not coord.authenticated


async def test_failed_read_of_a_characteristic_is_tolerated(
    hass: HomeAssistant, entry, no_ble, clock, caplog
) -> None:
    caplog.set_level(logging.DEBUG, logger=coord_mod.__name__)
    coord = await _setup(hass, entry)
    assert await _connect_with(hass, coord, _ReadFails(FakeDevice(coord)))
    assert "reading" in caplog.text and "failed" in caplog.text
    assert coord.connected and coord.authenticated
    assert CHAR_HISTORY in coord.last_payloads  # the later reads went on


async def test_bleak_callback_reaches_the_event_loop(
    hass: HomeAssistant, entry, no_ble
) -> None:
    coord = await _setup(hass, entry)
    client, _ = _attach(coord)
    coord._on_disconnected(client)
    await hass.async_block_till_done()
    assert coord._client is None


async def test_stale_disconnect_callback_is_ignored(
    hass: HomeAssistant, entry, no_ble
) -> None:
    coord = await _setup(hass, entry)
    client, _ = _attach(coord)
    coord._async_handle_disconnect(FakeClient())  # an older connection
    assert coord._client is client


async def test_write_error_becomes_a_command_error(
    hass: HomeAssistant, entry, no_ble
) -> None:
    coord = await _setup(hass, entry)
    client, _ = _attach(coord)
    client.write_gatt_char = AsyncMock(side_effect=BleakError("link lost"))
    with pytest.raises(HomeAssistantError, match="link lost"):
        await coord._async_write(b"\x01\x04")


async def test_init_not_authenticated_reauthenticates_then_gives_up(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    """Every init query answered "not authenticated" (02 fe 03)."""
    coord = await _setup(hass, entry)
    _, device = _attach(coord, initialized=False)
    coord.authenticated = device.authenticated = True
    device.on_write = None
    # The device forgets the login: it answers every query with error 03.
    original = device.write

    def refuse(data: bytes) -> None:
        device.written.append(data)
        device.notify("02fe03" * 2)

    device.write = refuse
    with pytest.raises(HomeAssistantError, match="error 03"):
        await coord.async_set_target(30)
    device.write = original


# ------------------------------------------------------------ notifications


async def test_notification_edge_cases(
    hass: HomeAssistant, entry, no_ble, caplog
) -> None:
    caplog.set_level(logging.DEBUG, logger=coord_mod.__name__)
    coord = await _setup(hass, entry)
    _attach(coord)
    # Too short for a reading or a status: ignored.
    coord.handle_notification(CHAR_TEMPERATURE, b"\x01")
    assert coord.data.temperature is None
    coord.handle_notification(CHAR_STATUS, b"\x01\x02")
    assert coord.data.status is None
    # A zero length byte is no frame; with nothing else it is dropped.
    coord.handle_notification(CHAR_COMMAND, b"\x00")
    assert "zero frame length" in caplog.text
    assert coord._rx_rest == b""
    # A frame that no decoder knows, and an ack for another probe.
    coord.handle_notification(CHAR_COMMAND, bytes.fromhex("02ee01"))
    assert "unhandled frame" in caplog.text
    other_probe = bytes.fromhex("09020500000000000000")  # target ack, probe 5
    caplog.clear()
    coord.handle_notification(CHAR_COMMAND, other_probe)
    assert "unhandled frame" in caplog.text
    # Nothing is processed once the entry unloads.
    before = dict(coord.last_payloads)
    coord._unloading = True
    coord.handle_notification(CHAR_TEMPERATURE, bytes.fromhex("4c1f00"))
    assert coord.last_payloads == before
    coord._unloading = False


# ------------------------------------------------------------ session


async def test_probe_in_station_makes_the_estimate_stale(
    hass: HomeAssistant, entry, no_ble
) -> None:
    coord = await _setup(hass, entry)
    _attach(coord)
    assert not coord.probe_in_station
    coord.handle_notification(
        CHAR_STATUS, (1 << BIT_PROBE_CHARGING).to_bytes(5, "little")
    )
    assert coord.probe_in_station
    assert coord.eta_stale is True


async def test_oven_temperature_checks(hass: HomeAssistant, entry, no_ble) -> None:
    coord = await _setup(hass, entry)
    with pytest.raises(ServiceValidationError):
        coord.async_set_oven_temperature(180)  # no cooking session
    coord._set_session(_session())
    with pytest.raises(ServiceValidationError, match="oven temperature"):
        coord.async_set_oven_temperature(OVEN_MAX_C + 1)
    assert coord.session is not None and coord.session.oven_temperature is None


async def test_calibration_and_cook_values_out_of_range(
    hass: HomeAssistant, entry, no_ble
) -> None:
    coord = await _setup(hass, entry)
    _attach(coord)
    with pytest.raises(ServiceValidationError):
        await coord.async_set_calibration(1000)
    with pytest.raises(ServiceValidationError):
        await coord.async_set_target(10_000)


async def test_end_of_a_session_is_stored_once(
    hass: HomeAssistant, entry, no_ble
) -> None:
    coord = await _setup(hass, entry)
    session = _session()
    curve = [(i * 60, 40.0 + i) for i in range(HISTORY_MIN_POINTS)]
    coord.tracker.curve = list(curve)
    coord._end_session(session)
    await hass.async_block_till_done()
    assert len(coord.cook_history) == 1
    coord.tracker.curve = list(curve)
    coord._end_session(session)  # the same cook ends a second time
    await hass.async_block_till_done()
    assert len(coord.cook_history) == 1


async def test_stale_timer_stops_when_the_session_is_gone(
    hass: HomeAssistant, entry, no_ble, freezer
) -> None:
    coord = await _setup(hass, entry)
    freezer.move_to(T0)
    coord.tracker.held = (T0.timestamp() + 600, "estimate", None)
    with patch.object(coord.tracker, "next_change", return_value=5):
        coord.session = _session()
        coord._schedule_stale_check()
        assert coord._stale_unsub is not None
        coord.session = None  # the cook ended before the timer fired
        freezer.tick(10)
        from pytest_homeassistant_custom_component.common import async_fire_time_changed

        async_fire_time_changed(hass)
        await hass.async_block_till_done()
    assert coord._stale_unsub is None


def test_stored_custom_settings_are_checked() -> None:
    assert coord_mod._custom_from_data({"mode": "bogus"}) is None
    assert coord_mod._pre_alarm_c(None) is None
    assert coord_mod._pre_alarm_c(12345) is None
