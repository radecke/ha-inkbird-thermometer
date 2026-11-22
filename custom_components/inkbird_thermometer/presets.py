"""Food presets of the Inkbird app (INT14Tools.defaultPresetJsonSize26).

The app stores every preset in whole deg F; deg C is derived like in the app,
(F - 32) / 1.8 rounded half up. A preset is sent with its original deg F
value so the device gets exactly what the app would send (no deg C -> deg F
double rounding: 195 deg F shows as 91 deg C, which would go back as 196).
"""

from __future__ import annotations

from dataclasses import dataclass
from decimal import ROUND_HALF_UP, Decimal
from typing import Any, Final

from .protocol import DONENESS_BYTES

# Doneness index (app UI 0-5): state key, German and English label.
DONENESS: Final = (
    ("blue_rare", "Fast roh", "Blue rare"),
    ("rare", "Blutig (rare)", "Rare"),
    ("medium_rare", "Rosa (medium rare)", "Medium rare"),
    ("medium", "Zart rosa (medium)", "Medium"),
    ("medium_well", "Fast durch (medium well)", "Medium well"),
    ("well_done", "Durch", "Well done"),
)
DONENESS_KEYS: Final = tuple(key for key, _, _ in DONENESS)
# Doneness of foods without a choice (and the app's default for all).
DONENESS_DEFAULT: Final = 5

FOOD_INDEX_CUSTOM: Final = 26

# 6-stage table of the steak-type foods, deg F by doneness index.
_SIX: Final = {0: 110, 1: 120, 2: 130, 3: 140, 4: 150, 5: 160}

# Index -> (state key, German, English, {doneness index: deg F}).
_FOODS: Final = (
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
FOOD_KEYS: Final = tuple(food[0] for food in _FOODS)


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
    if not 0 <= food_index < len(_FOODS):
        return {}
    return dict(_FOODS[food_index][3])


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
    if food is None or not 1 <= food <= len(_FOODS):
        return None
    return food - 1


def doneness_index_from_byte(doneness: int | None) -> int | None:
    """Wire doneness byte -> index 0-5, None for unknown bytes."""
    if doneness is None or doneness not in DONENESS_BYTES:
        return None
    return DONENESS_BYTES.index(doneness)


def as_dict() -> dict[str, Any]:
    """The table for the card (websocket ``inkbird_thermometer/presets``)."""
    return {
        "foods": [
            {
                "index": index,
                "key": key,
                "name": name_de,
                "name_en": name_en,
                "doneness": [
                    {
                        "index": doneness,
                        "fahrenheit": fahrenheit,
                        "celsius": f_to_c(fahrenheit),
                    }
                    for doneness, fahrenheit in sorted(table.items())
                ],
                "default_doneness": DONENESS_DEFAULT if table else None,
            }
            for index, (key, name_de, name_en, table) in enumerate(_FOODS)
        ],
        "doneness": [
            {"index": index, "key": key, "name": name_de, "name_en": name_en}
            for index, (key, name_de, name_en) in enumerate(DONENESS)
        ],
        "custom_index": FOOD_INDEX_CUSTOM,
        "pre_alarm": [0, 5, 10, 20, 30],
    }
