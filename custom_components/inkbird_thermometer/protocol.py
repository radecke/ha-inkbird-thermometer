"""Inkbird INT-11I-B BLE protocol (pure functions, no Home Assistant).

Reverse engineered from the official app's traffic and verified against the
real device on 2026-11-22.

Command channel ff02: one write or notification holds one or more frames
``[len][cmd][payload...]`` with ``len = 1 + len(payload)``.

Temperatures on the wire are u16 little endian, degrees Fahrenheit x 100.
"""

from __future__ import annotations

from dataclasses import dataclass

# ff02 commands. Queries use the answer's command byte; setters use the
# command byte below the answer (app 2.1.19, INT11iHomeModel.parseCommendData).
CMD_SET_TARGET = 0x01  # host -> device: probe target
CMD_TARGET_ACK = 0x02  # device -> host: target (echo of the 8 payload bytes)
CMD_SET_UNIT = 0x03  # host -> device: display unit 'C' / 'F'
CMD_UNIT = 0x04  # device -> host: display unit
CMD_SET_DISPLAY_OFF = 0x07  # host -> device: display-off time, u16 LE seconds
CMD_DISPLAY_OFF = 0x08  # device -> host: display-off time
CMD_SET_CALIBRATION = 0x09  # host -> device: probe calibration
CMD_CALIBRATION = 0x0A  # device -> host: probe calibration
CMD_SET_SOUND = 0x0B  # host -> device: buzzer on / off
CMD_SOUND = 0x0C  # device -> host: buzzer state (0x11 = muted)
CMD_ACK_TEMP_ALARM = 0x0D  # host -> device: acknowledge a temperature alarm
CMD_ALARM_MODE = 0x11  # device -> host: alarm mode/repeat (read only)
CMD_DEVICE_INFO = 0x15  # device -> host: ids, firmware, probe RSSI
CMD_TIME_SYNC = 0x19  # host -> device: clock (u32 LE s + u16 LE ms)
CMD_TIME_SYNC_ACK = 0x20  # device -> host: seen in the iOS capture after 0x19
CMD_APPLY = 0x23  # host -> device: pre-alarm, sent after a target frame
CMD_APPLY_ACK = 0x24  # device -> host: pre-alarm (answer to 0x23 / 01 24)
CMD_PRE_ALARM = CMD_APPLY_ACK
CMD_SET_TIMER = 0x25  # host -> device: start a timer
CMD_TIMER = 0x26  # device -> host: timer flags, start, end
CMD_RESET_TIMER = 0x27  # host -> device: reset / acknowledge the timer
CMD_ACK_PRE_ALARM = 0x29  # host -> device: acknowledge the pre-alarm
CMD_ACK_PROBE_BATTERY = 0x35  # host -> device: acknowledge probe battery alarm
CMD_SET_NAME = 0x36  # host -> device: device name (UTF-8)
CMD_NAME = 0x37  # device -> host: device name
CMD_AUTH_CHALLENGE = 0xFB  # host sends empty, device answers with 6 bytes
CMD_AUTH_RESPONSE = 0xFC  # host sends 7 bytes, device answers 00 ok / 01 rejected
CMD_ERROR = 0xFE  # device -> host: error code for a frame

ERROR_NOT_AUTHENTICATED = 0x03

# Target mode byte
MODE_NONE = 0x00
MODE_LOW = 0x01
MODE_HIGH = 0x10
MODE_RANGE = 0x11

# Constant payload bytes the app sends with a high-only target.
LOW_SLOT_DEFAULT_F100 = 12000  # 120 deg F, ignored by the device in MODE_HIGH
DONENESS_NONE = 0x00
FOOD_CUSTOM = 0x1B  # food index 26 "custom" (wire byte = index + 1)
FOOD_INDEX_MAX = 30  # INT11iTools.foodName has 31 entries

# Doneness index (app UI 0-5) -> wire byte; INT14Tools.commendDegree.
DONENESS_BYTES = (0x00, 0x01, 0x03, 0x05, 0x07, 0x0A)

# Pre-alarm: one byte, the distance before the target in whole deg F. The
# Inkbird app offers 0/5/10/20/30 deg C as 0/9/18/36/54 deg F
# (INT11iDefaultPresetActivity advanceTemp); the integration takes any whole
# deg C from 0 to PRE_ALARM_MAX_C (the device's answer to a free value is
# tested on the device, not here).
PRE_ALARM_MAX_C = 140
PRE_ALARM_MAX_F = 0xFF
# The values of the app (deg C), still accepted by the services.
PRE_ALARM_LEGACY_C = (0, 5, 10, 20, 30)


def pre_alarm_c_to_f(celsius: int) -> int:
    """Whole deg C distance -> whole deg F distance (half up, at most 255)."""
    return min((celsius * 18 + 5) // 10, PRE_ALARM_MAX_F)


def pre_alarm_f_to_c(fahrenheit: int | None) -> int | None:
    """Whole deg F distance -> whole deg C (half up, at most PRE_ALARM_MAX_C);
    None if unknown or not a wire value."""
    if fahrenheit is None or not 0 <= fahrenheit <= PRE_ALARM_MAX_F:
        return None
    # 253-255 deg F would be 141-142 deg C: shown as the limit.
    return min((fahrenheit * 10 + 9) // 18, PRE_ALARM_MAX_C)


# Calibration limit in deg F x 100 (INT11iBaseSetPresenter: |value| <= 1260).
CALIBRATION_MAX_F100 = 1260
CALIBRATION_C_FACTOR = 180  # 1 deg C = 1.8 deg F = 180 (deg F x 100)

# Device name limit in UTF-8 bytes (INT11iBaseSetActivity: > 28 rejected).
NAME_MAX_BYTES = 28

# Temperatures meaning "no value" (history, i16).
NO_VALUE = frozenset({0x7FFE, 0x7FFF, -0x8000, -0x7FFE, -0x7FFF})

CHALLENGE_LEN = 6


class ProtocolError(ValueError):
    """Malformed data from the device."""


def crc8(data: bytes, poly: int, init: int) -> int:
    """CRC-8, MSB first, not reflected, no final xor.

    poly 0xD5 / init 0x00 = CRC-8/DVB-S2, poly 0x9B / init 0xFF =
    CRC-8/CDMA2000.
    """
    crc = init
    for byte in data:
        crc ^= byte
        for _ in range(8):
            crc = ((crc << 1) ^ poly) & 0xFF if crc & 0x80 else (crc << 1) & 0xFF
    return crc


def crc8_dvb_s2(data: bytes) -> int:
    """CRC-8/DVB-S2."""
    return crc8(data, 0xD5, 0x00)


def crc8_cdma2000(data: bytes) -> int:
    """CRC-8/CDMA2000."""
    return crc8(data, 0x9B, 0xFF)


@dataclass(frozen=True)
class Frame:
    """One ff02 frame."""

    cmd: int
    payload: bytes

    def hex(self) -> str:
        """Frame bytes as hex (for logs)."""
        return build_frame(self.cmd, self.payload).hex()


def build_frame(cmd: int, payload: bytes = b"") -> bytes:
    """``[len][cmd][payload]``."""
    if len(payload) > 254:
        raise ValueError("payload too long")
    return bytes((1 + len(payload), cmd)) + bytes(payload)


def split_frames(data: bytes) -> list[Frame]:
    """Split a write/notification into frames.

    Raises ProtocolError on a zero length byte or a frame running past the
    end of the data.
    """
    frames: list[Frame] = []
    pos = 0
    while pos < len(data):
        length = data[pos]
        if length == 0:
            raise ProtocolError(f"zero frame length at {pos} in {data.hex()}")
        end = pos + 1 + length
        if end > len(data):
            raise ProtocolError(f"truncated frame at {pos} in {data.hex()}")
        frames.append(Frame(data[pos + 1], bytes(data[pos + 2 : end])))
        pos = end
    return frames


def split_frames_partial(data: bytes) -> tuple[list[Frame], bytes]:
    """Split like split_frames, but return an incomplete last frame as rest.

    A zero length byte still raises ProtocolError.
    """
    frames: list[Frame] = []
    pos = 0
    while pos < len(data):
        length = data[pos]
        if length == 0:
            raise ProtocolError(f"zero frame length at {pos} in {data.hex()}")
        end = pos + 1 + length
        if end > len(data):
            return frames, bytes(data[pos:])
        frames.append(Frame(data[pos + 1], bytes(data[pos + 2 : end])))
        pos = end
    return frames, b""


# ------------------------------------------------------------ temperatures


def celsius_to_f100(celsius: float) -> int:
    """deg C -> deg F x 100, rounded to whole deg F like the app."""
    return round(celsius * 9 / 5 + 32) * 100


def f100_to_celsius(value: int) -> float:
    """deg F x 100 -> deg C (unrounded)."""
    return (value / 100 - 32) * 5 / 9


# ------------------------------------------------------------ authentication

AUTH_REQUEST = build_frame(CMD_AUTH_CHALLENGE)  # 01 fb


def build_auth_response(challenge: bytes, unix_millis: int) -> bytes:
    """Answer to the device's 6 byte challenge (``08 fc ...``)."""
    if len(challenge) != CHALLENGE_LEN:
        raise ValueError(f"challenge must be {CHALLENGE_LEN} bytes")
    sec, ms = divmod(unix_millis, 1000)
    head = ms.to_bytes(2, "little") + (sec & 0xFFFFFFFF).to_bytes(4, "little")
    x6 = crc8_dvb_s2(head)
    x7 = crc8_cdma2000(challenge)
    check = crc8_dvb_s2(head + bytes((x6, x7)))
    return build_frame(CMD_AUTH_RESPONSE, head + bytes((check,)))


def parse_challenge(frame: Frame) -> bytes | None:
    """Challenge bytes from a ``07 fb`` frame, else None."""
    if frame.cmd != CMD_AUTH_CHALLENGE or len(frame.payload) != CHALLENGE_LEN:
        return None
    return frame.payload


def parse_auth_result(frame: Frame) -> bool | None:
    """True = accepted (``02 fc 00``), False = rejected, None = other frame."""
    if frame.cmd != CMD_AUTH_RESPONSE or len(frame.payload) != 1:
        return None
    return frame.payload[0] == 0


def parse_error(frame: Frame) -> int | None:
    """Error code of a ``fe`` frame (03 = not authenticated), else None."""
    if frame.cmd != CMD_ERROR or not frame.payload:
        return None
    return frame.payload[0]


# ------------------------------------------------------------ target


def _apply_frame(probe: int, pre_alarm_f: int, app_layout: bool) -> bytes:
    """Pre-alarm frame sent after a target frame.

    ``04 23 <probe> 00 00`` is what the iOS app sends (verified on the
    device for high-only targets and clearing); the Android builders
    (INT11iDefaultPresetModel / INT11iCustomPresetModel.bleCommendTargetSet)
    send ``06 23 <probe> <pre-alarm deg F> 00 00 00``.
    """
    if not 0 <= pre_alarm_f <= 0xFF:
        raise ValueError(f"pre-alarm {pre_alarm_f} out of range")
    if not app_layout and pre_alarm_f == 0:
        return build_frame(CMD_APPLY, bytes((probe, 0x00, 0x00)))
    return build_frame(CMD_APPLY, bytes((probe, pre_alarm_f, 0x00, 0x00, 0x00)))


def _u16(value: int, what: str) -> bytes:
    if not 0 <= value <= 0xFFFF:
        raise ValueError(f"{what} {value} out of range")
    return value.to_bytes(2, "little")


def build_cook(
    mode: int,
    high_f100: int = 0,
    low_f100: int = 0,
    *,
    pre_alarm_f: int = 0,
    doneness: int = DONENESS_NONE,
    food: int = FOOD_CUSTOM,
    probe: int = 1,
) -> bytes:
    """Target frame plus pre-alarm frame for ``mode``.

    MODE_HIGH keeps the layout verified on the device (low slot 120 deg F,
    short pre-alarm frame when the pre-alarm is off). MODE_RANGE / MODE_LOW
    follow INT11iCustomPresetModel.bleCommendTargetSet: unused slot 0, long
    pre-alarm frame. (The app never builds MODE_LOW; its layout is assumed
    from the parser INT11iHomeModel.bleParseTargetTemp: low in bytes 4-5.)
    """
    if mode == MODE_HIGH:
        low_f100 = LOW_SLOT_DEFAULT_F100
        app_layout = False
    elif mode == MODE_RANGE:
        app_layout = True
    elif mode == MODE_LOW:
        high_f100 = 0
        app_layout = True
    else:
        raise ValueError(f"unsupported mode {mode:#x}")
    payload = (
        bytes((probe, mode))
        + _u16(high_f100, "high")
        + _u16(low_f100, "low")
        + bytes((doneness & 0xFF, food & 0xFF))
    )
    return build_frame(CMD_SET_TARGET, payload) + _apply_frame(
        probe, pre_alarm_f, app_layout
    )


def build_set_target(celsius: float, probe: int = 1) -> bytes:
    """High-only target for ``probe``, followed by the apply frame."""
    return build_cook(MODE_HIGH, celsius_to_f100(celsius), probe=probe)


def build_clear_target(probe: int = 1) -> bytes:
    """Remove the target of ``probe``, followed by the apply frame."""
    payload = bytes((probe, MODE_NONE)) + bytes(6)
    return build_frame(CMD_SET_TARGET, payload) + _apply_frame(probe, 0, False)


def build_pre_alarm(pre_alarm_f: int, probe: int = 1) -> bytes:
    """Pre-alarm frame on its own (app layout); the device answers 0x24."""
    return _apply_frame(probe, pre_alarm_f, True)


@dataclass(frozen=True)
class TargetAck:
    """Decoded ``0x02`` ack (echo of the target payload)."""

    probe: int
    mode: int
    high_f100: int
    low_f100: int
    doneness: int
    food: int

    @property
    def target_celsius(self) -> float | None:
        """High target in deg C (1 decimal), None without a high target."""
        if not self.mode & MODE_HIGH:
            return None
        return round(f100_to_celsius(self.high_f100), 1)

    @property
    def low_celsius(self) -> float | None:
        """Low limit in deg C (1 decimal), None without a low limit."""
        if not self.mode & MODE_LOW:
            return None
        return round(f100_to_celsius(self.low_f100), 1)


def parse_target_ack(frame: Frame) -> TargetAck | None:
    """Decode a ``09 02 ...`` frame, else None."""
    if frame.cmd != CMD_TARGET_ACK or len(frame.payload) != 8:
        return None
    p = frame.payload
    return TargetAck(
        probe=p[0],
        mode=p[1],
        high_f100=int.from_bytes(p[2:4], "little"),
        low_f100=int.from_bytes(p[4:6], "little"),
        doneness=p[6],
        food=p[7],
    )


def parse_pre_alarm(frame: Frame) -> int | None:
    """Pre-alarm deg F of probe 1 from ``0x24`` (``0f <pre> ...``), else None.

    INT11iHomeModel.bleParsePreAlarmData: byte 0 skipped, byte 1 + i = probe i.
    """
    if frame.cmd != CMD_PRE_ALARM or len(frame.payload) < 2:
        return None
    return frame.payload[1]


# ------------------------------------------------------------ ff01 / 2a19


@dataclass(frozen=True)
class TemperatureReading:
    """Decoded ff01 notification."""

    # None when the device sends a no-value marker (probe in the station).
    celsius: float | None
    raw_f100: int
    # Byte 2, meaning unknown (diagnostics only); None if not sent.
    unknown: int | None


def parse_temperature(data: bytes) -> TemperatureReading | None:
    """Probe temperature from ff01 (bytes 0-1, i16 LE, deg F x 100).

    0x7ffe/0x7fff/0x8000 mean "no value" (app: INT11iHomeModel); the device
    sends 0x7ffe while the probe sits in the station, which would otherwise
    read as 164.3 deg C.
    """
    if len(data) < 2:
        return None
    raw = int.from_bytes(data[0:2], "little", signed=True)
    return TemperatureReading(
        celsius=None if raw in NO_VALUE else round(f100_to_celsius(raw), 2),
        raw_f100=raw,
        unknown=data[2] if len(data) > 2 else None,
    )


def parse_battery(data: bytes) -> tuple[int | None, int | None]:
    """(station %, probe %) from 2a19; missing bytes are None."""
    station = data[0] if len(data) > 0 else None
    probe = data[1] if len(data) > 1 else None
    return station, probe


# ------------------------------------------------------------ init / queries


def build_time_sync(unix_millis: int) -> bytes:
    """``07 19 <s u32 LE><ms u16 LE>`` (INT14Tools.timeService)."""
    sec, ms = divmod(unix_millis, 1000)
    return build_frame(
        CMD_TIME_SYNC,
        (sec & 0xFFFFFFFF).to_bytes(4, "little") + ms.to_bytes(2, "little"),
    )


QUERY_UNIT = build_frame(CMD_UNIT)  # 01 04
QUERY_TARGET = build_frame(CMD_TARGET_ACK, b"\x01")  # 02 02 01
QUERY_DISPLAY_OFF = build_frame(CMD_DISPLAY_OFF)  # 01 08
QUERY_CALIBRATION = build_frame(CMD_CALIBRATION, b"\xff")  # 02 0a ff
QUERY_SOUND = build_frame(CMD_SOUND)  # 01 0c
QUERY_ALARM_MODE = build_frame(CMD_ALARM_MODE)  # 01 11
QUERY_DEVICE_INFO = build_frame(CMD_DEVICE_INFO)  # 01 15
QUERY_PRE_ALARM = build_frame(CMD_PRE_ALARM)  # 01 24
QUERY_TIMER = build_frame(CMD_TIMER, b"\x01")  # 02 26 01
QUERY_NAME = build_frame(CMD_NAME, b"\x01")  # 02 37 01

# INT11iHomeModel.getInitData (after the time sync), with the answer's cmd.
INIT_QUERIES: tuple[tuple[bytes, int], ...] = (
    (QUERY_UNIT, CMD_UNIT),
    (QUERY_TARGET, CMD_TARGET_ACK),
    (QUERY_DISPLAY_OFF, CMD_DISPLAY_OFF),
    (QUERY_CALIBRATION, CMD_CALIBRATION),
    (QUERY_SOUND, CMD_SOUND),
    (QUERY_ALARM_MODE, CMD_ALARM_MODE),
    (QUERY_DEVICE_INFO, CMD_DEVICE_INFO),
    (QUERY_PRE_ALARM, CMD_PRE_ALARM),
    (QUERY_TIMER, CMD_TIMER),
    (QUERY_NAME, CMD_NAME),
)


# ------------------------------------------------------------ settings


def build_unit(fahrenheit: bool) -> bytes:
    """``02 03 43`` (C) / ``02 03 46`` (F); INT11iBaseSetModel.changeUnit."""
    return build_frame(CMD_SET_UNIT, b"F" if fahrenheit else b"C")


def parse_unit(frame: Frame) -> str | None:
    """'F' or 'C' from ``0x04`` (INT11iHomeModel.bleParseDeviceUnit)."""
    if frame.cmd != CMD_UNIT or not frame.payload:
        return None
    return "F" if frame.payload[0] == 0x46 else "C"


SOUND_ON = build_frame(CMD_SET_SOUND, b"\x5a\x02")  # 03 0b 5a 02
SOUND_OFF = build_frame(CMD_SET_SOUND, b"\x11\x01")  # 03 0b 11 01


def build_sound(on: bool) -> bytes:
    """Buzzer on/off; INT11iBaseSetModel.changeVolume(2) / changeVolume(0)."""
    return SOUND_ON if on else SOUND_OFF


def parse_sound(frame: Frame) -> bool | None:
    """Buzzer on from ``0x0c`` (0x11 = muted; bleParseMuteMode)."""
    if frame.cmd != CMD_SOUND or not frame.payload:
        return None
    return frame.payload[0] != 0x11


# INT11iTools.getBacklightTimeList
DISPLAY_OFF_SECONDS = (5, 10, 30, 60, 90, 120)


def build_display_off(seconds: int) -> bytes:
    """``03 07 <u16 LE>``; INT11iSelectListModel.sendAutoSleep."""
    return build_frame(CMD_SET_DISPLAY_OFF, _u16(seconds, "display-off time"))


def parse_display_off(frame: Frame) -> int | None:
    """Seconds from ``03 08 <u16 LE>`` (bleParseBacklightTime)."""
    if frame.cmd != CMD_DISPLAY_OFF or len(frame.payload) != 2:
        return None
    return int.from_bytes(frame.payload, "little")


def build_calibration(celsius: int, probe: int = 1) -> bytes:
    """``0e 09 <probe> <i16 LE n x 180> 00 x 10``.

    INT11iBaseSetModel.changeCalibration(0, value) with value = n x 100 for
    a device in deg F and n x 900 / 5 = n x 180 for deg C
    (INT11iBaseSetPresenter.handleMessage 5/6); HA always uses deg C.
    """
    value = celsius * CALIBRATION_C_FACTOR
    if abs(value) > CALIBRATION_MAX_F100:
        raise ValueError(f"calibration {celsius} deg C out of range")
    return build_frame(
        CMD_SET_CALIBRATION,
        bytes((probe,)) + value.to_bytes(2, "little", signed=True) + bytes(10),
    )


def parse_calibration(frame: Frame) -> int | None:
    """Offset in deg F x 100 from ``0x0a`` (bytes 1-2, i16 LE; TempCompen)."""
    if frame.cmd != CMD_CALIBRATION or len(frame.payload) < 3:
        return None
    return int.from_bytes(frame.payload[1:3], "little", signed=True)


def build_name(name: str) -> bytes:
    """``[len] 36 01 <UTF-8>``; INT11iBaseSetModel.changeNickName."""
    raw = name.encode()
    if not raw or len(raw) > NAME_MAX_BYTES:
        raise ValueError(f"name must be 1-{NAME_MAX_BYTES} UTF-8 bytes")
    return build_frame(CMD_SET_NAME, b"\x01" + raw)


def parse_name(frame: Frame) -> str | None:
    """Name from ``[len] 37 01 <UTF-8>`` (bleParseDeviceName)."""
    if frame.cmd != CMD_NAME or not frame.payload or frame.payload[0] != 0x01:
        return None
    return frame.payload[1:].decode(errors="replace")


@dataclass(frozen=True)
class AlarmModeInfo:
    """``0x11`` answer (bleParsePresetWarnInfo); meaning partly unknown."""

    mode: int  # 0x11 -> app alarmMode 0, else 1
    times: int
    interval: int


def parse_alarm_mode(frame: Frame) -> AlarmModeInfo | None:
    """Decode ``04 11 <mode> <times> <interval>``."""
    if frame.cmd != CMD_ALARM_MODE or len(frame.payload) < 3:
        return None
    p = frame.payload
    return AlarmModeInfo(mode=p[0], times=p[1], interval=p[2])


@dataclass(frozen=True)
class DeviceInfo:
    """``0x15`` answer (INT11iHomeModel.bleParseDeviceInfo)."""

    mac: str  # bytes 0-5, reversed = BLE address
    udid: str  # bytes 6-9, hex
    firmware: str  # bytes 10-15, ASCII
    probe_address: str  # bytes 17-22, hex
    probe_firmware: str  # bytes 23-28, ASCII
    probe_rssi: int  # byte 29, read as signed dBm (app keeps the raw byte)


def _ascii(data: bytes) -> str:
    return data.split(b"\x00", 1)[0].decode("ascii", errors="replace")


def parse_device_info(frame: Frame) -> DeviceInfo | None:
    """Decode the ``0x15`` device info, else None."""
    if frame.cmd != CMD_DEVICE_INFO or len(frame.payload) < 30:
        return None
    p = frame.payload
    rssi = p[29]
    return DeviceInfo(
        mac=":".join(f"{b:02X}" for b in reversed(p[0:6])),
        udid=p[6:10].hex(),
        firmware=_ascii(p[10:16]),
        probe_address=p[17:23].hex(),
        probe_firmware=_ascii(p[23:29]),
        probe_rssi=rssi - 256 if rssi > 127 else rssi,
    )


def parse_time_sync_ack(frame: Frame) -> int | None:
    """Unix seconds from ``05 20 <u32 LE>`` (seen in the iOS capture)."""
    if frame.cmd != CMD_TIME_SYNC_ACK or len(frame.payload) != 4:
        return None
    return int.from_bytes(frame.payload, "little")


# ------------------------------------------------------------ timer

TIMER_COUNT_UP = 0x80  # flag bit 7: count up; clear = count down


def build_timer(countdown: bool, start: int, end: int, probe: int = 1) -> bytes:
    """``0a 25 <flags> <start u32 LE> <end u32 LE>``; INT11iCDActivity.doSetUpTimer.

    flags = probe mask, +0x80 for counting up; start = now, end = now +
    duration (unix seconds), in both modes.
    """
    flags = probe | (0 if countdown else TIMER_COUNT_UP)
    return build_frame(
        CMD_SET_TIMER,
        bytes((flags,))
        + (start & 0xFFFFFFFF).to_bytes(4, "little")
        + (end & 0xFFFFFFFF).to_bytes(4, "little"),
    )


# ``03 27 01 00``: reset (INT11iCDActivity.doResetTimer) = timer alarm ack.
RESET_TIMER = build_frame(CMD_RESET_TIMER, b"\x01\x00")


@dataclass(frozen=True)
class TimerInfo:
    """``0x26`` answer (bleParseTimeClock)."""

    flags: int
    start: int
    end: int

    @property
    def countdown(self) -> bool:
        """True when counting down (flag bit 7 clear)."""
        return not self.flags & TIMER_COUNT_UP


def parse_timer(frame: Frame) -> TimerInfo | None:
    """Decode ``0a 26 <flags> <start u32 LE> <end u32 LE>``."""
    if frame.cmd != CMD_TIMER or len(frame.payload) < 9:
        return None
    p = frame.payload
    return TimerInfo(
        flags=p[0],
        start=int.from_bytes(p[1:5], "little"),
        end=int.from_bytes(p[5:9], "little"),
    )


# ------------------------------------------------------------ alarms / ff03

# Acknowledge frames (AlertPresenter.bleCommendSend).
ACK_TEMP_ALARM = build_frame(CMD_ACK_TEMP_ALARM, b"\x0f")  # 02 0d 0f
ACK_PRE_ALARM = build_frame(CMD_ACK_PRE_ALARM, b"\x0f\x00")  # 03 29 0f 00
ACK_PROBE_BATTERY = build_frame(CMD_ACK_PROBE_BATTERY, b"\x0f")  # 02 35 0f
ACK_TIMER = RESET_TIMER  # 03 27 01 00

# ff03 status bits, LSB first per byte (StringUtils.hex2Binary2 reverses
# each byte; Int11iItemModel.parseDeviceStateData).
BIT_PROBE_CONNECTED = 0
BIT_PROBE_CHARGING = 1  # probe sits in the station
BIT_TOO_COLD = 3  # internal low alarm
BIT_TARGET_REACHED = 4  # internal high alarm (target reached / range: too hot)
BIT_OVER_TEMP = 7  # internal over-temperature (overwritten by bit 15 in the app)
BIT_UNDER_TEMP = 8
BIT_PRE_ALARM = 9
BIT_AMBIENT_HIGH = 10
BIT_AMBIENT_LOW = 11
BIT_PAIRED = 12
BIT_PROBE_BATTERY = 14
BIT_OVER_TEMP_2 = 15
BIT_STATION_CHARGING = 16
BIT_AUTHENTICATED = 24
BIT_TIMER_ALARM = 27
BIT_TIMER_RUNNING = 31
BIT_DEVICE_HOT = 35
BIT_DEVICE_COLD = 36


def parse_status(data: bytes) -> int | None:
    """ff03 status as an int: bit n = byte n // 8, bit n % 8 (LSB first).

    The app needs at least 39 bits (5 bytes).
    """
    if len(data) < 5:
        return None
    return int.from_bytes(data, "little")


def status_bit(status: int, bit: int) -> bool:
    """One bit of a parse_status() value."""
    return bool(status >> bit & 1)


def ack_frames(status: int | None) -> bytes:
    """Acknowledge frames for the active alarm bits (temperature ack if none)."""
    frames = b""
    if status is not None:
        if any(
            status_bit(status, bit)
            for bit in (
                BIT_TOO_COLD,
                BIT_TARGET_REACHED,
                BIT_OVER_TEMP,
                BIT_OVER_TEMP_2,
            )
        ):
            frames += ACK_TEMP_ALARM
        if status_bit(status, BIT_TIMER_ALARM):
            frames += ACK_TIMER
        if status_bit(status, BIT_PRE_ALARM):
            frames += ACK_PRE_ALARM
        if status_bit(status, BIT_PROBE_BATTERY):
            frames += ACK_PROBE_BATTERY
    return frames or ACK_TEMP_ALARM


# ------------------------------------------------------------ ff04 history


@dataclass(frozen=True)
class History:
    """ff04 short history: one probe value per minute from ``start``."""

    start: int  # unix seconds of the first sample
    samples: tuple[float | None, ...]  # deg C (2 decimals), None = no value


def parse_history(data: bytes) -> History | None:
    """Decode ff04 (INT11iHomeModel.bleParseNearlyHistory).

    Byte 0 = number of sample bytes, bytes 2-5 = start (u32 LE seconds),
    then i16 LE deg F x 100 per 60 s; 0x7ffe/0x7fff/0x8000 = no value.
    """
    if len(data) < 6:
        return None
    count = data[0] // 2
    body = data[6 : 6 + count * 2]
    samples: list[float | None] = []
    for i in range(len(body) // 2):
        raw = int.from_bytes(body[2 * i : 2 * i + 2], "little", signed=True)
        samples.append(None if raw in NO_VALUE else round(f100_to_celsius(raw), 2))
    return History(start=int.from_bytes(data[2:6], "little"), samples=tuple(samples))
