"""0.7.0: the integration's own food list (ADR 0077) replaces the app's 26 foods."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any
from unittest.mock import patch

import pytest
import voluptuous as vol
import yaml

pytest.importorskip("pytest_homeassistant_custom_component")

from pytest_homeassistant_custom_component.common import MockConfigEntry
from test_integration import MILLIS, _attach, _device_id, _setup, _state

from custom_components.inkbird_thermometer import (
    coordinator as coord_mod,
    foods,
    presets,
)
from custom_components.inkbird_thermometer.const import (
    DOMAIN,
    history_storage_key,
    recent_storage_key,
    session_storage_key,
)
from custom_components.inkbird_thermometer.protocol import (
    MODE_HIGH,
    build_cook,
    celsius_to_f100,
    f100_to_celsius,
    pre_alarm_c_to_f,
    pre_alarm_f_to_c,
)
from custom_components.inkbird_thermometer.session import (
    LARGE_FOODS,
    CookSession,
    is_large_food,
    session_doneness,
    session_food,
)
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ServiceValidationError
from homeassistant.util import dt as dt_util

COMPONENT = Path(presets.__file__).parent
FOOD = "sensor.int_11i_b_food"
DONENESS = "sensor.int_11i_b_doneness"
T0 = dt_util.parse_datetime("2026-11-22T17:00:00+00:00")

# Foods per category of the freed list (57 foods + custom).
CATEGORY_COUNTS = {
    "rind": 9,
    "schwein": 12,
    "gefluegel": 6,
    "ente": 5,
    "lamm": 3,
    "wild": 5,
    "fisch": 12,
    "hack": 5,
    "custom": 1,
}

# The app's index -> the key shown now (None: no successor, old key stays).
LEGACY_MAP = {
    0: "veal_steak",
    1: "beef_steak",
    2: "chicken_whole",
    3: "lamb_rack",
    4: "burger",
    5: "pork_chop",
    6: "fish",
    7: "turkey_whole",
    8: "beef_steak",  # steak (retired)
    9: "brisket",
    10: "ground_meat",
    11: "chicken_whole",
    12: "ground_poultry",
    13: "pulled_pork",
    14: "ribs",  # no successor
    15: "spareribs",
    16: "salmon",
    17: "halibut",
    18: "shrimp",
    19: "lobster",
    20: "shellfish",  # no successor
    21: "scallops",
    22: "sausage_raw",
    23: "fresh_ham",
    24: "roast_beef",
    25: "venison",
    26: "custom",
}


@pytest.fixture
def clock():
    """The clock of the auth test vector (as in test_integration)."""
    with patch.object(coord_mod.time, "time_ns", return_value=MILLIS * 1_000_000):
        yield


async def _start(hass: HomeAssistant, entry: MockConfigEntry, **data: Any) -> None:
    await hass.services.async_call(
        DOMAIN,
        "start_cook",
        {"device_id": _device_id(hass, entry), **data},
        blocking=True,
    )
    await hass.async_block_till_done()


# ------------------------------------------------------------ the list


def test_list_counts_per_category() -> None:
    counts: dict[str, int] = {}
    for food in foods.FOODS:
        counts[food.category] = counts.get(food.category, 0) + 1
    assert counts == CATEGORY_COUNTS
    assert len(foods.FOODS) == 58
    assert [c.key for c in foods.CATEGORIES] == list(CATEGORY_COUNTS)
    assert len(set(foods.FOOD_KEYS)) == 58


def test_levels_ascend_and_differ() -> None:
    multi = 0
    for food in foods.FOODS:
        temps = [celsius for _, celsius in food.levels]
        assert temps == sorted(set(temps)), food.key  # strictly ascending
        keys = [key for key, _ in food.levels]
        assert keys == [k for k in foods.LEVEL_KEYS if k in keys], food.key
        if food.key == "custom":
            assert not food.levels and food.target is None and food.default is None
        elif food.levels:
            multi += 1
            assert len(food.levels) >= 2 and food.target is None, food.key
            assert food.default in keys, food.key  # the default level exists
        else:
            assert food.target is not None and food.default is None, food.key
    assert multi == 27  # foods with named levels


def test_every_target_is_a_whole_fahrenheit_value() -> None:
    for food in foods.FOODS:
        for celsius in [c for _, c in food.levels] + [food.target or 0]:
            if not celsius:
                continue
            f100 = celsius_to_f100(celsius)
            assert f100 % 100 == 0  # what the device takes
            # Never more than half a deg F (0.28 deg C) from the chosen value.
            assert abs(f100_to_celsius(f100) - celsius) <= 0.2778 + 1e-9, food.key


def test_short_names_have_no_bracket_part() -> None:
    for food in foods.FOODS:
        for short, full in (
            (food.short_de, food.name_de),
            (food.short_en, food.name_en),
        ):
            assert short and "(" not in short and "/" not in short, food.key
            assert full.startswith(short.split(",")[0]) or short in full, food.key
    by_key = foods.FOODS_BY_KEY
    assert by_key["beef_steak"].short_de == "Rindersteak"
    assert by_key["beef_steak"].name_de.startswith("Rindersteak (")
    assert by_key["chicken_whole"].short_de == "Hähnchen, ganz"


def test_carryover_classes_and_default_pre_alarm() -> None:
    assert foods.CARRYOVER_C == {"small": 3, "roast": 7, "bird": 6}
    by_key = foods.FOODS_BY_KEY
    assert by_key["beef_steak"].pre_alarm == 3
    assert by_key["chicken_breast"].pre_alarm == 3
    assert by_key["pulled_pork"].pre_alarm == 7
    assert by_key["chicken_whole"].pre_alarm == 6
    assert by_key["turkey_whole"].pre_alarm == 6
    assert by_key["custom"].pre_alarm == 0
    assert {f.carryover for f in foods.FOODS} == {"small", "roast", "bird", None}
    assert [f.key for f in foods.FOODS if f.carryover is None] == ["custom"]
    # The classes survive the device's whole deg F: 3 -> 5, 6 -> 11, 7 -> 13.
    for celsius, fahrenheit in ((3, 5), (6, 11), (7, 13)):
        assert pre_alarm_c_to_f(celsius) == fahrenheit
        assert pre_alarm_f_to_c(fahrenheit) == celsius


def test_websocket_table_shape() -> None:
    table = presets.as_dict()
    by_key = {f["key"]: f for f in table["foods"]}
    assert by_key["beef_steak"]["levels"] == [
        {"key": "rare", "celsius": 44, "fahrenheit": 111},  # 111 F = 43.9 C
        {"key": "medium_rare", "celsius": 48, "fahrenheit": 118},
        {"key": "medium", "celsius": 55, "fahrenheit": 131},
        {"key": "well_done", "celsius": 60, "fahrenheit": 140},
    ]
    assert by_key["beef_steak"]["default_level"] == "medium"
    assert by_key["beef_steak"]["target"] is None
    one = by_key["chicken_thigh"]
    assert one["levels"] == [] and one["default_level"] is None
    assert (one["target"], one["target_fahrenheit"], one["pre_alarm"]) == (80, 176, 3)
    assert json.loads(json.dumps(table)) == table  # JSON-safe


def test_doneness_names_are_english_in_both_languages() -> None:
    table = presets.as_dict()
    assert [(d["key"], d["name"], d["name_en"]) for d in table["doneness"]] == [
        ("rare", "rare", "rare"),
        ("medium_rare", "medium rare", "medium rare"),
        ("medium", "medium", "medium"),
        ("well_done", "well done", "well done"),
    ]
    for name in ("strings.json", "translations/en.json", "translations/de.json"):
        data = json.loads((COMPONENT / name).read_text(encoding="utf-8"))
        states = data["entity"]["sensor"]["cook_doneness"]["state"]
        assert states == {
            "blue_rare": "blue rare",
            "rare": "rare",
            "medium_rare": "medium rare",
            "medium": "medium",
            "medium_well": "medium well",
            "well_done": "well done",
        }
        options = data["selector"]["cook_doneness_level"]["options"]
        assert set(options) == set(foods.LEVEL_KEYS)


def test_strings_name_every_food_and_keys_match() -> None:
    def keys(node: Any, path: str = "") -> set[str]:
        if isinstance(node, dict):
            return {k for key, v in node.items() for k in keys(v, f"{path}/{key}")}
        return {path}

    strings = json.loads((COMPONENT / "strings.json").read_text(encoding="utf-8"))
    for name in ("translations/en.json", "translations/de.json"):
        other = json.loads((COMPONENT / name).read_text(encoding="utf-8"))
        assert keys(strings) == keys(other), name
        assert set(other["entity"]["sensor"]["cook_food"]["state"]) == set(
            presets.FOOD_STATE_KEYS
        )
        assert set(other["selector"]["cook_food"]["options"]) == set(foods.FOOD_KEYS)
    de = json.loads((COMPONENT / "translations/de.json").read_text(encoding="utf-8"))
    state = de["entity"]["sensor"]["cook_food"]["state"]
    assert state["beef_steak"] == "Rindersteak" and state["ribs"] == "Rippen"
    en = strings["entity"]["sensor"]["cook_food"]["state"]
    assert en["beef_steak"] == "Beef steak" and en["shellfish"] == "Shellfish"


def test_services_yaml_offers_the_list() -> None:
    services = yaml.safe_load((COMPONENT / "services.yaml").read_text(encoding="utf-8"))
    fields = services["start_cook"]["fields"]
    assert fields["food"]["selector"]["select"]["options"] == list(foods.FOOD_KEYS)
    assert fields["doneness_level"]["selector"]["select"]["options"] == list(
        foods.LEVEL_KEYS
    )
    assert "default" not in fields["pre_alarm"]
    assert "default" not in fields["food_index"]


# ------------------------------------------------------------ old -> new


def test_all_old_indexes_map_to_a_successor() -> None:
    assert len(presets.LEGACY_FOOD_KEYS) == 27 == len(LEGACY_MAP)
    for index, expected in LEGACY_MAP.items():
        assert presets.food_key_from_index(index) == expected, index
        # By key, too (stored data): the same successor.
        old_key = presets.LEGACY_FOOD_KEYS[index]
        assert presets.migrate_food_key(old_key) == expected, old_key
    assert presets.food_key_from_index(27) is None
    assert presets.food_key_from_index(None) is None
    # The two without a successor stay readable under their old key.
    assert presets.LEGACY_ONLY_KEYS == ("ribs", "shellfish")
    assert set(presets.FOOD_STATE_KEYS) == set(foods.FOOD_KEYS) | {"ribs", "shellfish"}
    # Idempotent: a key of the list stays.
    for key in presets.FOOD_STATE_KEYS:
        assert presets.migrate_food_key(key) == key
    assert presets.migrate_food_key("nonsense") is None
    assert presets.migrate_food_key(None) is None


def test_old_doneness_goes_to_a_level_the_food_has() -> None:
    migrate = presets.migrate_doneness
    assert migrate("beef_steak", "medium_rare") == "medium_rare"
    assert migrate("beef_steak", "blue_rare") == "rare"
    assert migrate("beef_steak", "medium_well") == "well_done"
    assert migrate("pork_chop", "medium_rare") == "medium"  # lacks rare/medium rare
    assert migrate("veal_steak", "rare") == "medium"
    assert migrate("lamb_rack", "rare") == "medium_rare"
    assert migrate("chicken_whole", "well_done") is None  # one target: no level
    assert migrate("custom", "rare") is None
    assert migrate("ribs", "rare") is None  # legacy only
    assert migrate("beef_steak", "nonsense") is None
    assert migrate(None, "rare") is None
    for food in foods.FOODS:
        for old in presets.DONENESS_KEYS:
            level = migrate(food.key, old)
            assert level is None or level in dict(food.levels), (food.key, old)


@pytest.mark.parametrize("index", range(27))
def test_session_food_of_every_old_index_is_a_valid_option(index: int) -> None:
    for doneness in range(6):
        session = CookSession(
            started=T0,
            mode=16,
            target=60.0,
            low=None,
            food_index=index,
            doneness_index=doneness,
        )
        assert session_food(session) == LEGACY_MAP[index]
        assert session_food(session) in presets.FOOD_STATE_KEYS
        assert session_doneness(session) in (None, *presets.DONENESS_KEYS)


def test_session_of_the_lists_own_pick_keeps_its_keys() -> None:
    session = CookSession(
        started=T0,
        mode=16,
        target=55.0,
        low=None,
        food_index=26,  # what the device reports for a food of the list
        doneness_index=0,
        food_key="beef_steak",
        doneness_key="medium",
    )
    assert session_food(session) == "beef_steak"
    assert session_doneness(session) == "medium"
    # A single-target food has no doneness, whatever the device's byte says.
    session = session.with_(food_key="chicken_breast", doneness_key=None)
    assert session_doneness(session) is None
    # Custom (no key): the device's index 26.
    plain = session.with_(food_key=None)
    assert session_food(plain) == "custom"
    assert session_doneness(plain) is None
    # Round trip through the store.
    assert CookSession.from_dict(session.as_dict()) == session


def test_stall_foods_follow_to_their_successors() -> None:
    """The app's large foods stay large under their new keys."""
    old_large = ("beef_brisket", "pork_shoulder", "bbq_ribs", "roast", "ribs",
                 "fresh_ham", "turkey", "custom")  # fmt: skip
    for key in old_large:
        index = presets.LEGACY_FOOD_KEYS.index(key)
        session = CookSession(
            started=T0, mode=16, target=90.0, low=None, food_index=index
        )
        assert is_large_food(session), key
    for key in ("chicken", "beef", "salmon", "lamb", "sausage"):
        index = presets.LEGACY_FOOD_KEYS.index(key)
        session = CookSession(
            started=T0, mode=16, target=90.0, low=None, food_index=index
        )
        assert not is_large_food(session), key
    assert LARGE_FOODS <= set(presets.FOOD_STATE_KEYS)
    own = CookSession(
        started=T0, mode=16, target=85.0, low=None, food_index=26, food_key="brisket"
    )
    assert is_large_food(own)
    assert not is_large_food(own.with_(food_key="chicken_breast"))


# ------------------------------------------------------------ device reports


@pytest.mark.parametrize(
    ("byte", "expected"),
    [(0x0A, "brisket"), (0x0F, "ribs"), (0x15, "shellfish"), (0x1B, "custom")],
)
async def test_device_reports_an_old_index_shows_the_new_key(
    hass: HomeAssistant, entry, no_ble, clock, byte: int, expected: str
) -> None:
    coord = await _setup(hass, entry)
    _, device = _attach(coord)
    # Target ack: probe 1, target mode, 195 F, low slot, doneness 0a, food byte.
    device.notify(f"09020110cc4be02e0a{byte:02x}")
    await hass.async_block_till_done()
    assert _state(hass, FOOD) == expected
    assert expected in hass.states.get(FOOD).attributes["options"]
    assert coord.data.food == byte  # the raw device value stays


async def test_app_food_replaces_the_pick_but_custom_keeps_it(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    coord = await _setup(hass, entry)
    _, device = _attach(coord)
    await _start(hass, entry, food="beef_steak", doneness_level="rare")
    assert _state(hass, FOOD) == "beef_steak" and _state(hass, DONENESS) == "rare"
    started = coord.session.started
    # The device repeats the target as custom (a reconnect): the pick stays.
    device.notify("09020110782ae02e001b")
    await hass.async_block_till_done()
    assert coord.session.started == started
    assert _state(hass, FOOD) == "beef_steak" and _state(hass, DONENESS) == "rare"
    # The app picks one of its own foods: that one shows (as its successor).
    device.notify("09020110782ae02e0a0f")  # ribs (index 14), doneness byte 0a
    await hass.async_block_till_done()
    assert coord.session.started == started
    assert coord.session.food_key is None
    assert _state(hass, FOOD) == "ribs"


# ------------------------------------------------------------ old stores


async def test_old_session_store_shows_new_names_and_is_not_rewritten(
    hass: HomeAssistant, entry, no_ble, hass_storage
) -> None:
    data = CookSession(
        started=T0,
        mode=16,
        target=54.4,
        low=None,
        start_temperature=20.0,
        food_index=24,  # the app's "roast"
        doneness_index=3,
    ).as_dict()
    for key in ("food_key", "doneness_key"):
        del data[key]  # stored before 0.7
    hass_storage[session_storage_key(entry.entry_id)] = {
        "version": 1,
        "minor_version": 1,
        "key": session_storage_key(entry.entry_id),
        "data": {"session": data},
    }
    coord = await _setup(hass, entry)
    assert coord.session is not None and coord.session.food_index == 24
    assert _state(hass, FOOD) == "roast_beef"
    assert _state(hass, DONENESS) == "medium"
    stored = hass_storage[session_storage_key(entry.entry_id)]["data"]["session"]
    assert "food_key" not in stored


async def test_session_of_the_list_survives_a_restart(
    hass: HomeAssistant, entry, no_ble, clock, hass_storage
) -> None:
    coord = await _setup(hass, entry)
    _attach(coord)
    await _start(hass, entry, food="duck_breast", doneness_level="medium_rare")
    await hass.async_block_till_done(wait_background_tasks=True)
    stored = hass_storage[session_storage_key(entry.entry_id)]["data"]["session"]
    assert stored["food_key"] == "duck_breast"
    assert stored["doneness_key"] == "medium_rare"
    assert stored["food_index"] == 26
    assert await hass.config_entries.async_reload(entry.entry_id)
    await hass.async_block_till_done()
    assert _state(hass, FOOD) == "duck_breast"
    assert _state(hass, DONENESS) == "medium_rare"


async def test_old_history_reads_with_new_names_and_is_not_rewritten(
    hass: HomeAssistant, entry, no_ble, hass_storage
) -> None:
    from custom_components.inkbird_thermometer.diagnostics import (
        async_get_config_entry_diagnostics,
    )

    old = {
        "started": T0.isoformat(),
        "ended": T0.isoformat(),
        "duration_s": 7200,
        "food": "beef_brisket",
        "doneness": "blue_rare",  # 0.6 wrote the byte of "custom" too
        "curve": [[0, 20.0]],
    }
    hass_storage[history_storage_key(entry.entry_id)] = {
        "version": 1,
        "minor_version": 1,
        "key": history_storage_key(entry.entry_id),
        "data": {"cooks": [old], "custom": None},
    }
    coord = await _setup(hass, entry)
    assert coord.cook_history == [old]  # as written
    diag = await async_get_config_entry_diagnostics(hass, entry)
    last = diag["cook_history"]["last"]
    assert last["food"] == "brisket" and last["doneness"] is None
    assert coord.cook_history == [old]
    assert hass_storage[history_storage_key(entry.entry_id)]["data"]["cooks"] == [old]


async def test_old_recent_store_maps_to_the_list(
    hass: HomeAssistant, entry, no_ble, hass_storage
) -> None:
    hass_storage[recent_storage_key(entry.entry_id)] = {
        "version": 1,
        "minor_version": 1,
        "key": recent_storage_key(entry.entry_id),
        "data": {
            "recent": [
                {"food": "beef", "doneness": "blue_rare", "custom": None, "at": "a"},
                {"food": "steak", "doneness": "rare", "custom": None, "at": "b"},
                {"food": "hamburger", "doneness": "medium_well", "custom": None},
                {"food": "poultry", "doneness": None, "custom": None},
                {"food": "ribs", "doneness": "rare", "custom": None},
            ]
        },
    }
    coord = await _setup(hass, entry)
    assert [(i["food"], i["doneness"]) for i in coord.recent] == [
        ("beef_steak", "rare"),  # blue rare -> rare; steak -> the same: one item
        ("burger", "well_done"),  # medium well -> well done
        ("chicken_whole", None),
        ("ribs", None),  # no successor: stays under its old key
    ]


# ------------------------------------------------------------ start from the list


def _frame(high_f: int, pre_alarm_f: int, probe: int = coord_mod.PROBE) -> bytes:
    """What the device must get: custom (0x1b), doneness 0, the target."""
    return build_cook(
        MODE_HIGH,
        high_f * 100,
        0,
        pre_alarm_f=pre_alarm_f,
        doneness=0,
        food=0x1B,
        probe=probe,
    )


async def test_start_sends_custom_with_target_and_pre_alarm(
    hass: HomeAssistant, entry, no_ble, clock, hass_storage
) -> None:
    coord = await _setup(hass, entry)
    _, device = _attach(coord)

    # Beef steak, default level medium: 55 C = 131 F, small cut: 3 C = 5 F.
    await _start(hass, entry, food="beef_steak")
    assert device.written[-1] == _frame(131, 5)
    # Pinned bytes: probe 1, mode 0x10, 13100 = 0x332c, low slot, doneness 00,
    # food 1b (custom), then the pre-alarm frame (06 23 01: 5 F).
    assert device.written[-1] == bytes.fromhex("090101102c33e02e001b06230105000000")
    assert _state(hass, FOOD) == "beef_steak" and _state(hass, DONENESS) == "medium"
    assert coord.session.food_index == 26
    assert coord.session.target == pytest.approx(f100_to_celsius(13100))
    assert coord.session.pre_alarm == 3

    # Roast: 7 C = 13 F.  Pulled pork 90 C = 194 F.
    await _start(hass, entry, food="pulled_pork")
    assert device.written[-1] == _frame(194, 13)
    assert _state(hass, FOOD) == "pulled_pork" and _state(hass, DONENESS) == "unknown"
    assert coord.session.pre_alarm == 7

    # Whole bird: 6 C = 11 F.  Whole chicken 80 C = 176 F.
    await _start(hass, entry, food="chicken_whole")
    assert device.written[-1] == _frame(176, 11)
    assert coord.session.pre_alarm == 6

    # A level: duck breast well done 70 C = 158 F, small cut.
    await _start(hass, entry, food="duck_breast", doneness_level="well_done")
    assert device.written[-1] == _frame(158, 5)
    assert _state(hass, DONENESS) == "well_done"


async def test_the_command_bytes_of_a_list_start_are_pinned(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    coord = await _setup(hass, entry)
    _, device = _attach(coord)
    await _start(hass, entry, food="chicken_breast")  # 75 C = 167 F, small: 5 F
    frame = device.written[-1]
    assert frame == _frame(167, 5)
    # Probe 1, mode 0x10, 16700 = 0x413c, low slot, doneness 00, food 1b (custom),
    # then the pre-alarm frame (5 F).
    assert frame == bytes.fromhex("090101103c41e02e001b06230105000000")


async def test_given_target_and_pre_alarm_win(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    coord = await _setup(hass, entry)
    _, device = _attach(coord)
    # Pre-alarm given: its own value wins; 0 is off (no default then).
    await _start(hass, entry, food="beef_steak", pre_alarm=10)
    assert device.written[-1] == _frame(131, 18)
    await _start(hass, entry, food="beef_steak", pre_alarm=0)
    assert device.written[-1] == _frame(131, 0)
    await _start(hass, entry, food="beef_steak", pre_alarm="off")
    assert device.written[-1] == _frame(131, 0)
    # A target of the user: sent as given, the doneness is not claimed.
    await _start(hass, entry, food="beef_steak", doneness_level="rare", target=50)
    assert device.written[-1] == _frame(122, 5)
    assert coord.session.food_key == "beef_steak" and coord.session.doneness_key is None
    assert _state(hass, DONENESS) == "unknown"
    # The preset's own value keeps the doneness.
    await _start(hass, entry, food="beef_steak", doneness_level="rare", target=44)
    assert device.written[-1] == _frame(111, 5)
    assert _state(hass, DONENESS) == "rare"


async def test_custom_food_of_the_list_is_the_custom_path(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    coord = await _setup(hass, entry)
    _, device = _attach(coord)
    await _start(hass, entry, food="custom", target=63, pre_alarm=4)
    assert device.written[-1] == _frame(145, 7)
    assert coord.session.food_key is None and _state(hass, FOOD) == "custom"
    assert coord.custom_settings["target"] == pytest.approx(62.8)
    assert coord.recent[0]["food"] == "custom"
    # A food of the list leaves the remembered custom settings alone.
    await _start(hass, entry, food="beef_steak")
    assert coord.custom_settings["target"] == pytest.approx(62.8)


async def test_range_start_with_a_food_has_no_default_pre_alarm(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    coord = await _setup(hass, entry)
    _attach(coord)
    # Range mode: no pre-alarm (not even the food's), no default target.
    await _start(hass, entry, food="beef_steak", target=60, low=50)
    assert coord.session.pre_alarm == 0
    with pytest.raises(ServiceValidationError) as err:
        await _start(hass, entry, food="beef_steak", mode="range", low=50)
    assert err.value.translation_key == "target_required"


async def test_start_from_the_list_is_remembered_with_its_keys(
    hass: HomeAssistant, entry, no_ble, clock, hass_storage
) -> None:
    coord = await _setup(hass, entry)
    _attach(coord)
    await _start(hass, entry, food="lamb_leg", doneness_level="medium")
    await _start(hass, entry, food="salmon", oven_temperature=140)
    await hass.async_block_till_done(wait_background_tasks=True)
    assert [(i["food"], i["doneness"]) for i in coord.recent] == [
        ("salmon", "medium"),  # the food's default level
        ("lamb_leg", "medium"),
    ]
    assert coord.recent[0]["oven_temperature"] == 140.0
    saved = hass_storage[recent_storage_key(entry.entry_id)]["data"]["recent"]
    assert saved == coord.recent
    assert await hass.config_entries.async_reload(entry.entry_id)
    await hass.async_block_till_done()
    assert entry.runtime_data.recent == saved


async def test_start_validation_of_the_list(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    coord = await _setup(hass, entry)
    _, device = _attach(coord)
    written = len(device.written)
    for data, key in (
        ({"food": "duck_breast", "doneness_level": "rare"}, "doneness_not_available"),
        (
            {"food": "chicken_breast", "doneness_level": "medium"},
            "doneness_not_available",
        ),
        ({"food": "custom", "doneness_level": "medium"}, "doneness_not_available"),
        ({"food": "beef_steak", "food_index": 1}, "food_and_index"),
        ({"food": "beef_steak", "doneness": 2}, "food_and_index"),
    ):
        with pytest.raises(ServiceValidationError) as err:
            await _start(hass, entry, **data)
        assert err.value.translation_key == key, data
    for data in ({"food": "nonsense"}, {"food": "beef_steak", "doneness_level": "x"}):
        with pytest.raises(vol.Invalid):
            await _start(hass, entry, **data)
    assert len(device.written) == written
    assert coord.session is None and coord.recent == []


async def test_every_food_of_the_list_starts_with_valid_options(
    hass: HomeAssistant, entry, no_ble, clock
) -> None:
    """cook_food and cook_doneness only ever carry offered options."""
    coord = await _setup(hass, entry)
    _, device = _attach(coord)
    food_options = hass.states.get(FOOD).attributes["options"]
    doneness_options = hass.states.get(DONENESS).attributes["options"]
    for food in foods.FOODS:
        levels = [None] if not food.levels else [k for k, _ in food.levels]
        for level in levels:
            data: dict[str, Any] = {"food": food.key}
            if level:
                data["doneness_level"] = level
            if food.key == "custom":
                data["target"] = 60
            await _start(hass, entry, **data)
            assert _state(hass, FOOD) in food_options, food.key
            assert _state(hass, FOOD) == food.key
            state = _state(hass, DONENESS)
            assert state in doneness_options or state == "unknown", food.key
            assert (state == level) or (level is None and state == "unknown")
            # Whole deg F on the wire, the pre-alarm of its class.
            celsius = food.celsius(level) if food.key != "custom" else 60
            assert device.written[-1] == _frame(
                celsius_to_f100(celsius) // 100, pre_alarm_c_to_f(food.pre_alarm)
            ), (food.key, level)
