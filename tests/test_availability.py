"""log-when-unavailable: one info line per loss and per return of the connection."""

from __future__ import annotations

import logging
from unittest.mock import AsyncMock, patch

from bleak.exc import BleakError
import pytest

pytest.importorskip("pytest_homeassistant_custom_component")

from conftest import ADDR
from test_integration import (
    CHAR_COMMAND,
    FakeClient,
    FakeDevice,
    _connect_with,
    MILLIS,
    _setup,
)

from custom_components.inkbird_thermometer import coordinator as coord_mod
from homeassistant.core import HomeAssistant


@pytest.fixture
def clock():
    """The clock of the auth test vector (as in test_integration)."""
    with patch.object(coord_mod.time, "time_ns", return_value=MILLIS * 1_000_000):
        yield


def _infos(caplog: pytest.LogCaptureFixture) -> list[str]:
    """Info (and higher) messages of the coordinator."""
    return [
        r.getMessage()
        for r in caplog.records
        if r.name == coord_mod.__name__ and r.levelno >= logging.INFO
    ]


async def _failed_attempts(hass: HomeAssistant, coord) -> None:
    """No device known, then a failing connect: both only debug."""
    with patch.object(
        coord_mod.bluetooth, "async_ble_device_from_address", return_value=None
    ):
        assert not await coord._async_connect()
    with (
        patch.object(
            coord_mod.bluetooth,
            "async_ble_device_from_address",
            return_value=object.__new__(type("BLEDevice", (), {"name": "X"})),
        ),
        patch.object(
            coord_mod,
            "establish_connection",
            AsyncMock(side_effect=BleakError("no route")),
        ),
    ):
        assert not await coord._async_connect()
        assert not await coord._async_connect()
    await hass.async_block_till_done()


class _DropsDuringSubscribe(FakeClient):
    """The link drops while a subscription is pending.

    The bleak callback runs before ``start_notify`` returns or raises.
    """

    def __init__(self, coord, drop_on: str, **kwargs) -> None:
        super().__init__(FakeDevice(coord), **kwargs)
        self.coord = coord
        self.drop_on = drop_on

    async def start_notify(self, char, handler) -> None:
        if char.uuid == self.drop_on:
            self.coord._async_handle_disconnect(self)
            if char.uuid == CHAR_COMMAND:
                raise BleakError("device disconnected")
        await super().start_notify(char, handler)


async def test_first_connection_logs_nothing(
    hass: HomeAssistant, entry, no_ble, clock, caplog
) -> None:
    caplog.set_level(logging.INFO, logger=coord_mod.__name__)
    coord = await _setup(hass, entry)
    await _failed_attempts(hass, coord)
    assert await _connect_with(hass, coord, FakeClient(FakeDevice(coord)))
    assert _infos(caplog) == []


async def test_loss_and_return_log_once_each(
    hass: HomeAssistant, entry, no_ble, clock, caplog
) -> None:
    caplog.set_level(logging.INFO, logger=coord_mod.__name__)
    coord = await _setup(hass, entry)
    first = FakeClient(FakeDevice(coord))
    assert await _connect_with(hass, coord, first)
    assert _infos(caplog) == []

    coord._async_handle_disconnect(first)
    lost = _infos(caplog)
    assert len(lost) == 1
    assert "unavailable" in lost[0] and ADDR in lost[0]

    # Repeated failed attempts while away: nothing more at info level.
    await _failed_attempts(hass, coord)
    coord._async_handle_disconnect(first)  # stale duplicate callback
    assert len(_infos(caplog)) == 1

    assert await _connect_with(hass, coord, FakeClient(FakeDevice(coord)))
    back = _infos(caplog)
    assert len(back) == 2
    assert "available again" in back[1] and ADDR in back[1]

    # A second cycle logs one pair again.
    second = coord._client
    coord._async_handle_disconnect(second)
    assert await _connect_with(hass, coord, FakeClient(FakeDevice(coord)))
    assert len(_infos(caplog)) == 4
    # Already connected: nothing to do, nothing logged.
    assert await coord._async_connect()
    assert len(_infos(caplog)) == 4


async def test_no_message_when_unloading(
    hass: HomeAssistant, entry, no_ble, clock, caplog
) -> None:
    caplog.set_level(logging.INFO, logger=coord_mod.__name__)
    coord = await _setup(hass, entry)
    client = FakeClient(FakeDevice(coord))
    assert await _connect_with(hass, coord, client)
    assert await hass.config_entries.async_unload(entry.entry_id)
    await hass.async_block_till_done()
    coord._async_handle_disconnect(client)  # late callback of the closed link
    assert _infos(caplog) == []


async def test_failed_subscription_is_no_loss_and_no_return(
    hass: HomeAssistant, entry, no_ble, clock, caplog
) -> None:
    """A link that never came up is not a lost connection."""
    caplog.set_level(logging.INFO, logger=coord_mod.__name__)
    coord = await _setup(hass, entry)
    broken = FakeClient(FakeDevice(coord))
    broken.fail_notify = {CHAR_COMMAND}
    assert not await _connect_with(hass, coord, broken)
    coord._async_handle_disconnect(broken)  # the disconnect that follows
    assert await _connect_with(hass, coord, FakeClient(FakeDevice(coord)))
    assert _infos(caplog) == []


async def test_drop_while_subscribing_the_command_channel_logs_nothing(
    hass: HomeAssistant, entry, no_ble, clock, caplog
) -> None:
    """The callback runs before the exception: a link that never came up."""
    caplog.set_level(logging.INFO, logger=coord_mod.__name__)
    coord = await _setup(hass, entry)
    for _ in range(3):
        client = _DropsDuringSubscribe(coord, CHAR_COMMAND)
        assert not await _connect_with(hass, coord, client)
    assert _infos(caplog) == []
    assert await _connect_with(hass, coord, FakeClient(FakeDevice(coord)))
    assert _infos(caplog) == []


async def test_drop_while_subscribing_after_a_real_loss_logs_one_pair(
    hass: HomeAssistant, entry, no_ble, clock, caplog
) -> None:
    caplog.set_level(logging.INFO, logger=coord_mod.__name__)
    coord = await _setup(hass, entry)
    first = FakeClient(FakeDevice(coord))
    assert await _connect_with(hass, coord, first)
    coord._async_handle_disconnect(first)
    assert len(_infos(caplog)) == 1
    for _ in range(3):
        client = _DropsDuringSubscribe(coord, CHAR_COMMAND)
        assert not await _connect_with(hass, coord, client)
    assert len(_infos(caplog)) == 1
    assert await _connect_with(hass, coord, FakeClient(FakeDevice(coord)))
    infos = _infos(caplog)
    assert len(infos) == 2
    assert "unavailable" in infos[0] and "available again" in infos[1]


async def test_drop_while_subscribing_a_later_channel_is_no_return(
    hass: HomeAssistant, entry, no_ble, clock, caplog
) -> None:
    """ff02 is subscribed, then the link drops: not back yet."""
    caplog.set_level(logging.INFO, logger=coord_mod.__name__)
    coord = await _setup(hass, entry)
    first = FakeClient(FakeDevice(coord))
    assert await _connect_with(hass, coord, first)
    coord._async_handle_disconnect(first)
    assert len(_infos(caplog)) == 1

    client = _DropsDuringSubscribe(coord, "0000ff03-0000-1000-8000-00805f9b34fb")
    await _connect_with(hass, coord, client)
    assert coord._client is None
    assert len(_infos(caplog)) == 1  # no "available again" while disconnected

    assert await _connect_with(hass, coord, FakeClient(FakeDevice(coord)))
    infos = _infos(caplog)
    assert len(infos) == 2
    assert "available again" in infos[1]
