"""Protocol unit tests (no Home Assistant needed)."""

from __future__ import annotations

import importlib.util
from pathlib import Path
import sys

# Load protocol.py on its own: the package __init__ needs Home Assistant.
_PATH = (
    Path(__file__).resolve().parents[1]
    / "custom_components/inkbird_thermometer/protocol.py"
)
_spec = importlib.util.spec_from_file_location("inkbird_protocol", _PATH)
assert _spec is not None and _spec.loader is not None
_module = importlib.util.module_from_spec(_spec)
sys.modules["inkbird_protocol"] = _module
_spec.loader.exec_module(_module)

from inkbird_protocol import (
    ACK_PRE_ALARM,
    ACK_PROBE_BATTERY,
    ACK_TEMP_ALARM,
    ACK_TIMER,
    AUTH_REQUEST,
    BIT_AUTHENTICATED,
    BIT_PAIRED,
    BIT_PROBE_CONNECTED,
    BIT_TARGET_REACHED,
    BIT_TIMER_RUNNING,
    INIT_QUERIES,
    MODE_HIGH,
    MODE_LOW,
    MODE_RANGE,
    RESET_TIMER,
    SOUND_OFF,
    SOUND_ON,
    Frame,
    ProtocolError,
    ack_frames,
    build_auth_response,
    build_calibration,
    build_clear_target,
    build_cook,
    build_display_off,
    build_frame,
    build_name,
    build_pre_alarm,
    build_set_target,
    build_sound,
    build_time_sync,
    build_timer,
    build_unit,
    celsius_to_f100,
    crc8_cdma2000,
    crc8_dvb_s2,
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
    split_frames,
    split_frames_partial,
    status_bit,
)

CHECK = b"123456789"


def test_crc8_dvb_s2_check_value() -> None:
    # Catalogue check value of CRC-8/DVB-S2.
    assert crc8_dvb_s2(CHECK) == 0xBC


def test_crc8_cdma2000_check_value() -> None:
    # Catalogue check value of CRC-8/CDMA2000.
    assert crc8_cdma2000(CHECK) == 0xDA


def test_auth_request() -> None:
    assert AUTH_REQUEST == bytes.fromhex("01fb")


def test_auth_response_vector() -> None:
    challenge = bytes.fromhex("00e2c2dbec34")
    millis = 0x6B02B210 * 1000 + 801
    assert build_auth_response(challenge, millis) == bytes.fromhex("08fc210310b2026b58")


def test_parse_challenge_and_result() -> None:
    (frame,) = split_frames(bytes.fromhex("07fb00e2c2dbec34"))
    assert parse_challenge(frame) == bytes.fromhex("00e2c2dbec34")
    assert parse_auth_result(frame) is None
    assert parse_auth_result(split_frames(bytes.fromhex("02fc00"))[0]) is True
    assert parse_auth_result(split_frames(bytes.fromhex("02fc01"))[0]) is False


def test_parse_error() -> None:
    frames = split_frames(bytes.fromhex("02fe0302fe03"))
    assert [parse_error(f) for f in frames] == [3, 3]


def test_celsius_rounds_to_whole_fahrenheit() -> None:
    assert celsius_to_f100(30) == 8600
    assert celsius_to_f100(50) == 12200
    assert celsius_to_f100(37) == 9900  # 98.6 -> 99 deg F


def test_set_target_30() -> None:
    assert build_set_target(30) == bytes.fromhex("090101109821e02e001b0423010000")


def test_set_target_50() -> None:
    assert build_set_target(50) == bytes.fromhex("09010110a82fe02e001b0423010000")


def test_clear_target() -> None:
    assert build_clear_target() == bytes.fromhex("090101000000000000000423010000")


def test_build_frame() -> None:
    assert build_frame(0x23, b"\x01\x00\x00") == bytes.fromhex("0423010000")


def test_split_frames() -> None:
    data = bytes.fromhex("0902011098 21e02e001b 06240f00010066".replace(" ", ""))
    assert split_frames(data) == [
        Frame(0x02, bytes.fromhex("01109821e02e001b")),
        Frame(0x24, bytes.fromhex("0f00010066")),
    ]


def test_split_frames_rejects_truncated_and_zero_length() -> None:
    for bad in ("0902011098", "00fb"):
        try:
            split_frames(bytes.fromhex(bad))
        except ProtocolError:
            pass
        else:
            raise AssertionError(bad)


def test_parse_target_ack() -> None:
    frame = split_frames(bytes.fromhex("0902011098 21e02e001b".replace(" ", "")))[0]
    ack = parse_target_ack(frame)
    assert ack is not None
    assert (ack.probe, ack.mode, ack.high_f100, ack.low_f100) == (
        1,
        MODE_HIGH,
        8600,
        12000,
    )
    assert (ack.doneness, ack.food) == (0, 0x1B)
    assert ack.target_celsius == 30.0


def test_parse_target_ack_cleared_and_rounded() -> None:
    cleared = parse_target_ack(Frame(0x02, bytes.fromhex("0100000000000000")))
    assert cleared is not None and cleared.target_celsius is None
    rounded = parse_target_ack(Frame(0x02, bytes.fromhex("0110ac26e02e001b")))  # 9900
    assert rounded is not None and rounded.target_celsius == 37.2
    assert parse_target_ack(Frame(0x24, bytes(8))) is None


def test_parse_temperature() -> None:
    reading = parse_temperature(bytes.fromhex("4c1f05"))
    assert reading is not None
    assert reading.raw_f100 == 8012
    assert reading.celsius == 26.73
    assert reading.unknown == 5
    assert parse_temperature(bytes.fromhex("4c1f")).unknown is None
    assert parse_temperature(b"\x4c") is None
    # Probe in the station: the device sends the no-value marker 0x7ffe
    # (seen live 2026-11-22 12:27:25, ff01 "fe7f1b"); not 164.3 deg C.
    in_station = parse_temperature(bytes.fromhex("fe7f1b"))
    assert in_station is not None
    assert in_station.celsius is None
    assert parse_temperature(bytes.fromhex("ff7f00")).celsius is None
    assert parse_temperature(bytes.fromhex("008000")).celsius is None


def test_parse_battery() -> None:
    assert parse_battery(bytes.fromhex("6450")) == (100, 80)
    assert parse_battery(bytes.fromhex("64")) == (100, None)
    assert parse_battery(b"") == (None, None)


# ------------------------------------------------------------ 0.2.0

# Answer of the device to the iOS app's init queries (one ff02 notification,
# captured from the iOS app; device identifiers replaced).
INIT_ANSWER = bytes.fromhex(
    "052019b2026b02044302fe0103087800020c5a0d3701546865726d6f6d657465720d0a01"
    "000000b8fd84003ed9000004110101010c0e01104001000000004001004c1542000038c1"
    "a4a400000156312e312e34e600000000004276312e312e34e2000000000000000000000000"
    "00000000000000000000000000000000000000000000000000000000000002fe0106240f00"
    "01005003280f000a2601000000000000000009020110744074400a03055148088c00"
)
STATUS_BEFORE_AUTH = bytes.fromhex("0110c00400000000000000")
STATUS_AUTHENTICATED = bytes.fromhex("0110400500000000000000")
HISTORY = bytes.fromhex(
    "2e00e9ac026bfe7ffe7ffe7ffe7ffe7ffe7ffe7ffe7ffe7f45220d20fe7f1420f321fe7ffe7f"
    "fe7ffe7ffe7ffe7ffe7f651f4c1f000000000000"
)


def _frames(data: bytes) -> dict[int, Frame]:
    return {f.cmd: f for f in split_frames(data)}


def test_time_sync() -> None:
    # INT14Tools.timeService: u32 LE seconds + u16 LE milliseconds.
    assert build_time_sync(0x6B02B219 * 1000) == bytes.fromhex("071919b2026b0000")
    assert build_time_sync(0x6B02B210 * 1000 + 801) == bytes.fromhex("071910b2026b2103")


def test_init_queries() -> None:
    # INT11iHomeModel.getInitData (without the time sync).
    assert b"".join(q for q, _ in INIT_QUERIES) == bytes.fromhex(
        "01040202010108020aff010c011101150124022601023701"
    )
    assert [cmd for _, cmd in INIT_QUERIES] == [
        0x04,
        0x02,
        0x08,
        0x0A,
        0x0C,
        0x11,
        0x15,
        0x24,
        0x26,
        0x37,
    ]


def test_parse_init_answer() -> None:
    frames = _frames(INIT_ANSWER)
    assert parse_time_sync_ack(frames[0x20]) == 0x6B02B219
    assert parse_unit(frames[0x04]) == "C"
    assert parse_display_off(frames[0x08]) == 120
    assert parse_sound(frames[0x0C]) is True
    assert parse_name(frames[0x37]) == "Thermometer"
    assert parse_calibration(frames[0x0A]) == 0
    assert parse_pre_alarm(frames[0x24]) == 0
    timer = parse_timer(frames[0x26])
    assert timer is not None
    assert (timer.flags, timer.start, timer.end, timer.countdown) == (1, 0, 0, True)
    mode = parse_alarm_mode(frames[0x11])
    assert mode is not None and (mode.mode, mode.times, mode.interval) == (1, 1, 1)
    info = parse_device_info(frames[0x15])
    assert info is not None
    assert info.mac == "A4:C1:38:00:00:42"
    assert info.udid == "a4000001"
    assert info.firmware == "V1.1.4"
    assert info.probe_address == "000000000042"
    assert info.probe_firmware == "v1.1.4"
    assert info.probe_rssi == -30  # 0xe2
    ack = parse_target_ack(frames[0x02])
    assert ack is not None
    assert (ack.mode, ack.doneness, ack.food) == (MODE_HIGH, 0x0A, 0x03)
    assert ack.target_celsius == 73.9  # 165 deg F
    assert ack.low_celsius is None


def test_parsers_reject_other_frames() -> None:
    other = Frame(0x99, b"\x01\x02\x03")
    for parse in (
        parse_unit,
        parse_display_off,
        parse_sound,
        parse_name,
        parse_calibration,
        parse_pre_alarm,
        parse_timer,
        parse_alarm_mode,
        parse_device_info,
        parse_time_sync_ack,
    ):
        assert parse(other) is None, parse
    assert parse_name(Frame(0x37, b"\x02abc")) is None


def test_build_cook_high_keeps_verified_layout() -> None:
    assert build_cook(MODE_HIGH, 8600) == bytes.fromhex(
        "090101109821e02e001b0423010000"
    )
    # Pre-alarm 5 deg C = 9 deg F: long 0x23 frame like
    # INT11iDefaultPresetModel.bleCommendTargetSet; food/doneness bytes as given.
    assert build_cook(
        MODE_HIGH, 8600, pre_alarm_f=9, doneness=0x05, food=0x03
    ) == bytes.fromhex("090101109821e02e050306230109000000")


def test_build_cook_range_and_low() -> None:
    # INT11iCustomPresetModel.bleCommendTargetSet: mode 11, high, low,
    # doneness, food + 1, then 06 23 01 <pre> 00 00 00.
    assert build_cook(MODE_RANGE, 14000, 12200, pre_alarm_f=18) == bytes.fromhex(
        "09010111b036a82f001b06230112000000"
    )
    # Low only: high slot 0 (layout from bleParseTargetTemp, mode "01").
    assert build_cook(MODE_LOW, 9999, 12200) == bytes.fromhex(
        "090101010000a82f001b06230100000000"
    )


def test_target_ack_low() -> None:
    ack = parse_target_ack(Frame(0x02, bytes.fromhex("0111b036a82f001b")))
    assert ack is not None
    assert (ack.target_celsius, ack.low_celsius) == (60.0, 50.0)


def test_build_pre_alarm_alone() -> None:
    assert build_pre_alarm(36) == bytes.fromhex("06230124000000")


def test_settings_frames() -> None:
    # INT11iBaseSetModel.changeUnit / changeVolume, INT11iSelectListModel.
    assert build_unit(False) == bytes.fromhex("020343")
    assert build_unit(True) == bytes.fromhex("020346")
    assert build_sound(True) == SOUND_ON == bytes.fromhex("030b5a02")
    assert build_sound(False) == SOUND_OFF == bytes.fromhex("030b1101")
    assert build_display_off(120) == bytes.fromhex("03077800")
    assert build_display_off(5) == bytes.fromhex("03070500")


def test_calibration_frame() -> None:
    # INT11iBaseSetModel.changeCalibration(0, n x 180): flag 01, i16 LE,
    # then 3 x "0000" and 4 x "00".
    assert build_calibration(1) == bytes.fromhex("0e0901b400" + "00" * 10)
    assert build_calibration(-7) == bytes.fromhex("0e090114fb" + "00" * 10)
    assert parse_calibration(Frame(0x0A, bytes.fromhex("0114fb00"))) == -1260
    try:
        build_calibration(8)
    except ValueError:
        pass
    else:
        raise AssertionError("8 deg C accepted")


def test_name_frame() -> None:
    # INT11iBaseSetModel.changeNickName: "3601" + UTF-8, length prefix.
    assert build_name("Grill") == bytes.fromhex("0736014772696c6c")
    assert build_name("Ä") == bytes.fromhex("043601c384")
    for bad in ("", "x" * 29, "ä" * 15):
        try:
            build_name(bad)
        except ValueError:
            pass
        else:
            raise AssertionError(bad)
    assert build_name("ä" * 14)[0] == 30


def test_timer_frames() -> None:
    # INT11iCDActivity.doSetUpTimer: flags 01 (down) / 81 (up), start, end.
    start = 0x6B02B219
    assert build_timer(True, start, start + 3600) == bytes.fromhex(
        "0a250119b2026b29c0026b"
    )
    assert build_timer(False, start, start + 60) == bytes.fromhex(
        "0a258119b2026b55b2026b"
    )
    # INT11iCDActivity.doResetTimer
    assert RESET_TIMER == ACK_TIMER == bytes.fromhex("03270100")
    timer = parse_timer(Frame(0x26, bytes.fromhex("8119b2026b55b2026b")))
    assert timer is not None and not timer.countdown and timer.end == start + 60


def test_ack_frames() -> None:
    # AlertPresenter.bleCommendSend
    assert ACK_TEMP_ALARM == bytes.fromhex("020d0f")
    assert ACK_PRE_ALARM == bytes.fromhex("03290f00")
    assert ACK_PROBE_BATTERY == bytes.fromhex("02350f")
    assert ack_frames(None) == ACK_TEMP_ALARM
    assert ack_frames(0) == ACK_TEMP_ALARM
    everything = (1 << 4) | (1 << 9) | (1 << 14) | (1 << 27)
    assert ack_frames(everything) == bytes.fromhex("020d0f0327010003290f0002350f")
    assert ack_frames(1 << 15) == ACK_TEMP_ALARM
    assert ack_frames(1 << 9) == ACK_PRE_ALARM


def test_parse_status_samples() -> None:
    # Real ff03 samples; bits LSB first per byte (StringUtils.hex2Binary2).
    before = parse_status(STATUS_BEFORE_AUTH)
    after = parse_status(STATUS_AUTHENTICATED)
    assert before is not None and after is not None

    def bits(value: int) -> list[int]:
        return [b for b in range(value.bit_length()) if status_bit(value, b)]

    assert bits(before) == [0, 12, 22, 23, 26]
    assert bits(after) == [0, 12, 22, 24, 26]
    assert status_bit(after, BIT_PROBE_CONNECTED)
    assert status_bit(after, BIT_PAIRED)
    assert status_bit(after, BIT_AUTHENTICATED)
    assert not status_bit(before, BIT_AUTHENTICATED)
    assert not status_bit(after, BIT_TARGET_REACHED)
    assert status_bit(parse_status(bytes.fromhex("0000008000")), BIT_TIMER_RUNNING)
    assert parse_status(b"\x01\x10") is None


def test_parse_history_sample() -> None:
    history = parse_history(HISTORY)
    assert history is not None
    assert history.start == 0x6B02ACE9
    assert len(history.samples) == 23  # byte 0 = 46 data bytes
    assert history.samples[:9] == (None,) * 9
    assert history.samples[9] == 30.96  # 0x2245 = 87.73 deg F
    assert history.samples[10] == 27.81  # 0x200d = 82.05 deg F
    assert history.samples[11] is None
    assert history.samples[-2:] == (26.87, 26.73)  # 0x1f65, 0x1f4c
    assert parse_history(b"\x00\x00") is None


def test_split_frames_partial() -> None:
    frames, rest = split_frames_partial(bytes.fromhex("0204430d3701546865"))
    assert frames == [Frame(0x04, b"C")]
    assert rest == bytes.fromhex("0d3701546865")
    assert split_frames_partial(bytes.fromhex("020443")) == ([Frame(0x04, b"C")], b"")


if __name__ == "__main__":
    for name, func in list(globals().items()):
        if name.startswith("test_"):
            func()
    print("ok")
