"""Foods: the integration's own list (``foods.py``) and the Inkbird app's table.

The offered foods are the integration's (ADR 0077). The device only knows the
app's 26 foods plus custom: the integration sends custom with the target, so
the food stays in the integration. The app's table (INT14Tools.
defaultPresetJsonSize26) is kept to read what the device reports (a cook
started on the device or in the app) and the old stores, and for the old
``food_index`` of the services: the app stores every preset in whole deg F;
deg C is derived like in the app, (F - 32) / 1.8 rounded half up. Such a
preset is sent with its original deg F value so the device gets exactly what
the app would send (195 deg F shows as 91 deg C, which would go back as 196).
"""

from __future__ import annotations

from dataclasses import dataclass
from decimal import ROUND_HALF_UP, Decimal
from typing import Any, Final

from .foods import (
    CARRYOVER_C,
    CATEGORIES,
    FOOD_CUSTOM_KEY,
    FOOD_KEYS,
    FOODS,
    FOODS_BY_KEY,
    LEVEL_KEYS,
)
from .protocol import (
    DONENESS_BYTES,
    PRE_ALARM_LEGACY_C,
    PRE_ALARM_MAX_C,
    celsius_to_f100,
)

# Doneness (app UI index 0-5, the device's byte): state key, German and
# English name. Both languages use the English terms (ADR 0077); the four of
# ``LEVEL_KEYS`` are offered, blue rare and medium well stay readable states.
DONENESS: Final = (
    ("blue_rare", "blue rare", "blue rare"),
    ("rare", "rare", "rare"),
    ("medium_rare", "medium rare", "medium rare"),
    ("medium", "medium", "medium"),
    ("medium_well", "medium well", "medium well"),
    ("well_done", "well done", "well done"),
)
DONENESS_KEYS: Final = tuple(key for key, _, _ in DONENESS)
# Doneness of foods without a choice (and the app's default for all).
DONENESS_DEFAULT: Final = 5

FOOD_INDEX_CUSTOM: Final = 26

# 6-stage table of the steak-type foods, deg F by doneness index.
_SIX: Final = {0: 110, 1: 120, 2: 130, 3: 140, 4: 150, 5: 160}

# The app's foods: index -> (state key, German, English, {doneness index:
# deg F}). Read-only legacy: what the device reports, the old services.
_LEGACY_FOODS: Final = (
    ("veal_steak", "Kalbssteak", "Veal steaks", _SIX),
    ("beef", "Rind", "Beef", _SIX),
    ("chicken", "Hähnchen", "Chicken", {5: 165}),
    ("lamb", "Lamm", "Lamb", _SIX),
    ("hamburger", "Hamburger", "Hamburger", {1: 125, 2: 135, 3: 145, 4: 155, 5: 160}),
    ("pork", "Schwein", "Pork", {2: 145, 3: 150, 4: 155, 5: 160}),
    ("fish", "Fisch", "Fish", {5: 145}),
    ("turkey", "Truthahn", "Turkey", {5: 165}),
    ("steak", "Rindersteak", "Steaks", _SIX),
    ("beef_brisket", "Rinderbrust", "Beef brisket", {5: 195}),
    ("ground_meat", "Hackfleisch", "Ground meat", {5: 160}),
    ("poultry", "Geflügelfleisch", "Poultry meat", {5: 165}),
    ("poultry_mince", "Geflügelhackfleisch", "Poultry mince", {5: 165}),
    ("pork_shoulder", "Schweineschulter", "Pork shoulder", {5: 195}),
    ("ribs", "Rippen", "Ribs", _SIX),
    ("bbq_ribs", "Rippchen", "BBQ ribs", {5: 195}),
    ("salmon", "Lachs", "Salmon", {5: 145}),
    ("halibut", "Heilbutt", "Halibut", {5: 145}),
    ("shrimp", "Garnele", "Shrimp", {5: 145}),
    ("lobster", "Hummer", "Lobster", {5: 145}),
    ("shellfish", "Schalentiere", "Shellfish", {5: 145}),
    ("scallops", "Jakobsmuscheln", "Scallops", {5: 145}),
    ("sausage", "Würstchen", "Sausage", {5: 160}),
    (
        "fresh_ham",
        "Frischer Schinken",
        "Fresh hams",
        {1: 120, 2: 130, 3: 140, 4: 150, 5: 160},
    ),
    ("roast", "Braten", "Roasts", _SIX),
    ("venison", "Wildbret", "Venison chops", _SIX),
    ("custom", "Eigene", "Custom", {}),
)
LEGACY_FOOD_KEYS: Final = tuple(food[0] for food in _LEGACY_FOODS)
# Foods that are not offered any more: index -> index shown instead. "Steaks"
# (8) has the same table as "Beef" (1); the wire byte 9 stays valid and is
# read as beef.
RETIRED_FOODS: Final = {8: 1}

# The app's food key -> the key of the new list (ADR 0077). The same key stays
# where the food is the same. "ribs" and "shellfish" have no successor: they
# stay readable under their old name.
_LEGACY_TO_NEW: Final = {
    "veal_steak": "veal_steak",
    "beef": "beef_steak",
    "chicken": "chicken_whole",
    "lamb": "lamb_rack",
    "hamburger": "burger",
    "pork": "pork_chop",
    "fish": "fish",
    "turkey": "turkey_whole",
    "steak": "beef_steak",
    "beef_brisket": "brisket",
    "ground_meat": "ground_meat",
    "poultry": "chicken_whole",
    "poultry_mince": "ground_poultry",
    "pork_shoulder": "pulled_pork",
    "ribs": "ribs",
    "bbq_ribs": "spareribs",
    "salmon": "salmon",
    "halibut": "halibut",
    "shrimp": "shrimp",
    "lobster": "lobster",
    "shellfish": "shellfish",
    "scallops": "scallops",
    "sausage": "sausage_raw",
    "fresh_ham": "fresh_ham",
    "roast": "roast_beef",
    "venison": "venison",
    "custom": "custom",
}
assert tuple(_LEGACY_TO_NEW) == LEGACY_FOOD_KEYS
# Foods of the app without a successor, kept as readable state.
LEGACY_ONLY_KEYS: Final = ("ribs", "shellfish")
# State options of the food sensor: the new list and the legacy-only keys.
FOOD_STATE_KEYS: Final = (*FOOD_KEYS, *LEGACY_ONLY_KEYS)
# Every food key a stored item or a state can carry.
_KNOWN_FOOD_KEYS: Final = frozenset(FOOD_STATE_KEYS)


def normalize_food_index(index: int | None) -> int | None:
    """A retired food index -> the one shown instead; others unchanged."""
    return None if index is None else RETIRED_FOODS.get(index, index)


def food_key_from_index(index: int | None) -> str | None:
    """Device food index (app table) -> key of the new list (or a legacy-only
    key); None for an index outside the app's table."""
    index = normalize_food_index(index)
    if index is None or not 0 <= index < len(LEGACY_FOOD_KEYS):
        return None
    return _LEGACY_TO_NEW[LEGACY_FOOD_KEYS[index]]


def migrate_food_key(key: Any) -> str | None:
    """A stored food key of any version -> the current key; None if unknown.
    Keys of the new list pass unchanged (idempotent)."""
    if not isinstance(key, str):
        return None
    if key in _KNOWN_FOOD_KEYS:
        return key
    return _LEGACY_TO_NEW.get(key)


# Rank of every doneness key; the two the new list lacks go to a neighbour
# (blue rare -> rare, medium well -> well done).
_LEVEL_RANK: Final = {
    "blue_rare": 0,
    "rare": 0,
    "medium_rare": 1,
    "medium": 2,
    "medium_well": 3,
    "well_done": 3,
}


def migrate_doneness(food_key: str | None, doneness: Any) -> str | None:
    """Doneness key of a stored item for ``food_key`` (new key): None for a
    food with one target or without a choice; a level the food has stays,
    another one becomes the nearest level of the food (the higher on a tie);
    None for an unknown key."""
    food = None if food_key is None else FOODS_BY_KEY.get(food_key)
    if food is None or not food.levels or doneness not in _LEVEL_RANK:
        return None
    available = [level for level, _ in food.levels]
    if doneness in available:
        return str(doneness)
    rank = _LEVEL_RANK[doneness]
    return min(
        available,
        key=lambda level: (abs(_LEVEL_RANK[level] - rank), -_LEVEL_RANK[level]),
    )


def read_cook_record(record: dict[str, Any]) -> dict[str, Any]:
    """A stored cook record as it reads now: the food under its current key,
    the doneness one the food has. The store keeps the record as written
    (records are never rewritten); a record without a known food keeps its
    values."""
    food = migrate_food_key(record.get("food"))
    if food is None:
        return dict(record)
    return {
        **record,
        "food": food,
        "doneness": migrate_doneness(food, record.get("doneness")),
    }


def f_to_c(fahrenheit: int) -> int:
    """Whole deg F -> whole deg C, rounded half up like the app."""
    value = (Decimal(fahrenheit) - 32) / Decimal("1.8")
    return int(value.quantize(Decimal(1), rounding=ROUND_HALF_UP))


@dataclass(frozen=True)
class Preset:
    """One food/doneness entry."""

    food_index: int
    doneness_index: int
    fahrenheit: int

    @property
    def celsius(self) -> int:
        """Display value in deg C (as in the app)."""
        return f_to_c(self.fahrenheit)

    @property
    def f100(self) -> int:
        """Wire value (deg F x 100)."""
        return self.fahrenheit * 100


def doneness_choices(food_index: int) -> dict[int, int]:
    """{doneness index: deg F} of a food; empty for custom/unknown."""
    if not 0 <= food_index < len(_LEGACY_FOODS):
        return {}
    return dict(_LEGACY_FOODS[food_index][3])


def has_doneness_choice(food_index: int) -> bool:
    """True if the app lets the user choose a doneness for this food."""
    return len(doneness_choices(food_index)) > 1


def lookup(food_index: int, doneness_index: int | None) -> Preset | None:
    """Preset of a food (doneness None: the food's default), else None."""
    choices = doneness_choices(food_index)
    if not choices:
        return None
    if doneness_index is None:
        doneness_index = DONENESS_DEFAULT
    if (fahrenheit := choices.get(doneness_index)) is None:
        return None
    return Preset(food_index, doneness_index, fahrenheit)


def food_index_from_byte(food: int | None) -> int | None:
    """Wire food byte (index + 1) -> food index 0-26, None otherwise."""
    if food is None or not 1 <= food <= len(_LEGACY_FOODS):
        return None
    return normalize_food_index(food - 1)


def doneness_index_from_byte(doneness: int | None) -> int | None:
    """Wire doneness byte -> index 0-5, None for unknown bytes."""
    if doneness is None or doneness not in DONENESS_BYTES:
        return None
    return DONENESS_BYTES.index(doneness)


def _level_entry(key: str, celsius: int) -> dict[str, Any]:
    return {
        "key": key,
        "celsius": celsius,
        "fahrenheit": celsius_to_f100(celsius) // 100,
    }


def as_dict() -> dict[str, Any]:
    """The list for the card (websocket ``inkbird_thermometer/presets``).

    ``foods``: key, German/English name and short name, ``category``;
    ``levels`` (named doneness levels in rising order, each with deg C and the
    whole deg F the device gets) or ``target`` (one target in deg C, with
    ``target_fahrenheit``); ``default_level``; ``pre_alarm``: the food's
    default pre-alarm distance in deg C (its carry-over class, 0 = off).
    """
    return {
        "categories": [
            {"key": c.key, "name": c.name_de, "name_en": c.name_en} for c in CATEGORIES
        ],
        "foods": [
            {
                "key": f.key,
                "name": f.name_de,
                "name_en": f.name_en,
                "short": f.short_de,
                "short_en": f.short_en,
                "category": f.category,
                "levels": [_level_entry(k, c) for k, c in f.levels],
                "default_level": f.default,
                "target": f.target,
                "target_fahrenheit": None
                if f.target is None
                else celsius_to_f100(f.target) // 100,
                "pre_alarm": f.pre_alarm,
                "carryover": f.carryover,
            }
            for f in FOODS
        ],
        # The offered doneness levels, rising.
        "doneness": [
            {"key": key, "name": name_de, "name_en": name_en}
            for key, name_de, name_en in DONENESS
            if key in LEVEL_KEYS
        ],
        "custom": FOOD_CUSTOM_KEY,
        # Foods of the Inkbird app without a successor (readable states).
        "legacy_foods": [
            {"key": key, "name": name_de, "name_en": name_en}
            for key, name_de, name_en, _ in _LEGACY_FOODS
            if key in LEGACY_ONLY_KEYS
        ],
        # Default pre-alarm distance (deg C) per carry-over class.
        "carryover": dict(CARRYOVER_C),
        # The app's pre-alarm values (deg C) and the free maximum.
        "pre_alarm": list(PRE_ALARM_LEGACY_C),
        "pre_alarm_max": PRE_ALARM_MAX_C,
    }
