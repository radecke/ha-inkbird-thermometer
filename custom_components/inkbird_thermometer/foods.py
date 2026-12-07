"""The food list of the integration (ADR 0077): cuts, not the Inkbird app's 26 foods.

Every food has a key, a German and an English name, a short name (the name
without the bracket part, for the start button and the cook card), a category,
and either doneness levels (deg C) or one target. The device always gets the
custom food (index 26) with the target in whole deg F; the food and doneness
stay in the integration (session, recent starts).

Rules of the values (shared list of the run, German kitchen values):
- A source range gives its lower bound, rounded to whole deg C.
- Doneness names are the English ones: rare, medium rare, medium, well done.
- ``default`` is the doneness a pick starts with.
- ``carryover`` is the class of the temperature rise after the food leaves the
  heat; the default pre-alarm distance of a food is that rise (``CARRYOVER_C``):
  a small cut 3 deg C, a roast 7 deg C, a whole bird 6 deg C.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Final

# Doneness levels in rising order (state keys of ``cook_doneness``).
LEVEL_KEYS: Final = ("rare", "medium_rare", "medium", "well_done")

# Carry-over classes -> default pre-alarm distance in deg C.
CARRYOVER_C: Final = {"small": 3, "roast": 7, "bird": 6}

FOOD_CUSTOM_KEY: Final = "custom"


@dataclass(frozen=True)
class Category:
    """A group of foods in the picker."""

    key: str
    name_de: str
    name_en: str


# Order of the picker's rail; the keys are the card's group ids.
CATEGORIES: Final = (
    Category("rind", "Rind & Kalb", "Beef & Veal"),
    Category("schwein", "Schwein", "Pork"),
    Category("gefluegel", "Geflügel", "Poultry"),
    Category("ente", "Ente & Gans", "Duck & Goose"),
    Category("lamm", "Lamm", "Lamb"),
    Category("wild", "Wild", "Game"),
    Category("fisch", "Fisch & Meer", "Fish & Seafood"),
    Category("hack", "Hack & Wurst", "Mince & Sausage"),
    Category("custom", "Eigene Temperatur", "Custom temperature"),
)


@dataclass(frozen=True)
class Food:
    """One food of the list."""

    key: str
    name_de: str
    name_en: str
    short_de: str
    short_en: str
    category: str
    # ((level key, deg C), ...) in rising order; empty for a single target.
    levels: tuple[tuple[str, int], ...]
    # Deg C of a single-target food, None otherwise.
    target: int | None
    default: str | None
    carryover: str | None

    @property
    def pre_alarm(self) -> int:
        """Default pre-alarm distance in deg C (0 = off)."""
        return CARRYOVER_C.get(self.carryover or "", 0)

    def celsius(self, level: str | None) -> int | None:
        """Deg C of a doneness level (None: the default level) or of the
        single target (level None only); None if the food has no such one."""
        if self.target is not None:
            return self.target if level is None else None
        wanted = self.default if level is None else level
        return dict(self.levels).get(wanted or "")


def _food(
    key: str,
    name_de: str,
    name_en: str,
    short_de: str,
    short_en: str,
    category: str,
    *,
    levels: tuple[tuple[str, int], ...] = (),
    target: int | None = None,
    default: str | None = None,
    carryover: str | None = None,
) -> Food:
    return Food(
        key, name_de, name_en, short_de, short_en, category,
        levels, target, default, carryover,
    )  # fmt: skip


# fmt: off
FOODS: Final = (
    # Beef & veal
    _food("beef_steak", "Rindersteak (Rumpsteak, Entrecôte, Filet)", "Beef steak", "Rindersteak", "Beef steak", "rind", levels=(("rare", 44), ("medium_rare", 48), ("medium", 55), ("well_done", 60)), default="medium", carryover="small"),
    _food("roast_beef", "Roastbeef", "Roast beef", "Roastbeef", "Roast beef", "rind", levels=(("rare", 44), ("medium_rare", 48), ("medium", 55), ("well_done", 60)), default="medium", carryover="roast"),
    _food("beef_pot_roast", "Rinderbraten", "Beef pot roast", "Rinderbraten", "Beef pot roast", "rind", target=80, carryover="roast"),
    _food("tafelspitz", "Tafelspitz", "Boiled beef (tafelspitz)", "Tafelspitz", "Boiled beef", "rind", target=80, carryover="roast"),
    _food("brisket", "Rinderbrust (Brisket)", "Beef brisket", "Rinderbrust", "Beef brisket", "rind", target=85, carryover="roast"),
    _food("pulled_beef", "Pulled Beef", "Pulled beef", "Pulled Beef", "Pulled beef", "rind", target=88, carryover="roast"),
    _food("veal_steak", "Kalbssteak / -medaillon", "Veal steak, medallion", "Kalbssteak", "Veal steak", "rind", levels=(("medium", 56), ("well_done", 60)), default="medium", carryover="small"),
    _food("veal_roast", "Kalbsbraten", "Veal roast", "Kalbsbraten", "Veal roast", "rind", target=78, carryover="roast"),
    _food("veal_shank", "Kalbshaxe", "Veal shank", "Kalbshaxe", "Veal shank", "rind", target=80, carryover="roast"),
    # Pork
    _food("pork_tenderloin", "Schweinefilet", "Pork tenderloin", "Schweinefilet", "Pork tenderloin", "schwein", levels=(("medium", 58), ("well_done", 65)), default="well_done", carryover="small"),
    _food("pork_chop", "Schweinekotelett", "Pork chop", "Schweinekotelett", "Pork chop", "schwein", levels=(("medium", 58), ("well_done", 65)), default="well_done", carryover="small"),
    _food("pork_loin_roast", "Schweinerücken (Lachsbraten)", "Pork loin roast", "Schweinerücken", "Pork loin roast", "schwein", levels=(("medium", 60), ("well_done", 70)), default="well_done", carryover="roast"),  # Weber value only
    _food("pork_neck", "Schweinenacken", "Pork neck", "Schweinenacken", "Pork neck", "schwein", levels=(("medium", 70), ("well_done", 75)), default="well_done", carryover="roast"),
    _food("pork_roast", "Schweinebraten", "Pork roast", "Schweinebraten", "Pork roast", "schwein", levels=(("medium", 65), ("well_done", 70)), default="well_done", carryover="roast"),
    _food("crackling_roast", "Krustenbraten", "Crackling pork roast", "Krustenbraten", "Crackling pork roast", "schwein", target=70, carryover="roast"),
    _food("pork_belly", "Schweinebauch", "Pork belly", "Schweinebauch", "Pork belly", "schwein", target=80, carryover="roast"),
    _food("spareribs", "Spareribs", "Pork spareribs", "Spareribs", "Pork spareribs", "schwein", target=85, carryover="roast"),
    _food("pulled_pork", "Pulled Pork (Schulter)", "Pulled pork", "Pulled Pork", "Pulled pork", "schwein", target=90, carryover="roast"),
    _food("kassler", "Kassler", "Cured smoked pork loin", "Kassler", "Cured smoked pork loin", "schwein", levels=(("medium", 55), ("well_done", 64)), default="well_done", carryover="roast"),  # raw or cooked state not stated by the source
    _food("fresh_ham", "Frischer Schinken (roh)", "Fresh ham", "Frischer Schinken", "Fresh ham", "schwein", levels=(("medium", 63), ("well_done", 71)), default="well_done", carryover="roast"),  # US value only
    _food("precooked_ham", "Schinken, vorgegart (aufwärmen)", "Precooked ham (reheat)", "Schinken, vorgegart", "Precooked ham", "schwein", target=60, carryover="roast"),  # US value only
    # Poultry
    _food("chicken_breast", "Hähnchenbrust", "Chicken breast", "Hähnchenbrust", "Chicken breast", "gefluegel", target=75, carryover="small"),
    _food("chicken_thigh", "Hähnchenkeule / Unterschenkel / Flügel", "Chicken thigh, drumstick, wing", "Hähnchenkeule", "Chicken thigh", "gefluegel", target=80, carryover="small"),
    _food("chicken_whole", "Hähnchen, ganz", "Whole chicken", "Hähnchen, ganz", "Whole chicken", "gefluegel", target=80, carryover="bird"),
    _food("turkey_breast", "Putenbrust", "Turkey breast", "Putenbrust", "Turkey breast", "gefluegel", target=75, carryover="roast"),
    _food("turkey_leg", "Putenkeule", "Turkey leg", "Putenkeule", "Turkey leg", "gefluegel", target=80, carryover="roast"),
    _food("turkey_whole", "Pute, ganz", "Whole turkey", "Pute, ganz", "Whole turkey", "gefluegel", target=80, carryover="bird"),  # Weber value only
    # Duck & goose
    _food("duck_breast", "Entenbrust", "Duck breast", "Entenbrust", "Duck breast", "ente", levels=(("medium_rare", 56), ("medium", 60), ("well_done", 70)), default="medium", carryover="small"),
    _food("duck_legs", "Entenkeulen", "Duck legs", "Entenkeulen", "Duck legs", "ente", target=80, carryover="small"),
    _food("duck_whole", "Ente, ganz", "Whole duck", "Ente, ganz", "Whole duck", "ente", target=80, carryover="bird"),
    _food("goose_breast", "Gänsebrust", "Goose breast", "Gänsebrust", "Goose breast", "ente", levels=(("medium", 58), ("well_done", 72)), default="well_done", carryover="small"),
    _food("goose_whole", "Gans, ganz", "Whole goose", "Gans, ganz", "Whole goose", "ente", target=80, carryover="bird"),  # source is inconsistent in itself
    # Lamb
    _food("lamb_rack", "Lammkarree / -filet / -kotelett", "Lamb rack, loin, chops", "Lammkarree", "Lamb rack", "lamm", levels=(("medium_rare", 58), ("medium", 61), ("well_done", 65)), default="medium", carryover="small"),
    _food("lamb_leg", "Lammkeule", "Leg of lamb", "Lammkeule", "Leg of lamb", "lamm", levels=(("medium_rare", 60), ("medium", 63), ("well_done", 68)), default="medium", carryover="roast"),
    _food("lamb_shoulder", "Lammschulter", "Lamb shoulder", "Lammschulter", "Lamb shoulder", "lamm", target=68, carryover="roast"),
    # Game
    _food("venison", "Reh (Rücken, Keule)", "Roe deer (saddle, leg)", "Reh", "Roe deer", "wild", levels=(("medium", 55), ("well_done", 60)), default="medium", carryover="small"),
    _food("red_deer_saddle", "Hirschrücken", "Red deer saddle", "Hirschrücken", "Red deer saddle", "wild", levels=(("medium", 58), ("well_done", 63)), default="medium", carryover="small"),
    _food("red_deer_roast", "Hirschbraten", "Red deer roast", "Hirschbraten", "Red deer roast", "wild", levels=(("medium", 60), ("well_done", 65)), default="medium", carryover="roast"),
    _food("wild_boar_saddle", "Wildschweinrücken", "Wild boar saddle", "Wildschweinrücken", "Wild boar saddle", "wild", levels=(("medium", 64), ("well_done", 67)), default="well_done", carryover="small"),
    _food("wild_boar_roast", "Wildschweinbraten / -keule", "Wild boar roast, leg", "Wildschweinbraten", "Wild boar roast", "wild", target=75, carryover="roast"),
    # Fish & seafood
    _food("fish", "Fisch (allgemein)", "Fish (general)", "Fisch", "Fish", "fisch", levels=(("medium", 50), ("well_done", 60)), default="medium", carryover="small"),
    _food("salmon", "Lachs", "Salmon", "Lachs", "Salmon", "fisch", levels=(("medium", 50), ("well_done", 60)), default="medium", carryover="small"),
    _food("tuna", "Thunfisch", "Tuna", "Thunfisch", "Tuna", "fisch", levels=(("medium", 54), ("well_done", 60)), default="medium", carryover="small"),
    _food("pike_perch", "Zander", "Pike-perch", "Zander", "Pike-perch", "fisch", levels=(("medium", 58), ("well_done", 60)), default="medium", carryover="small"),
    _food("pollock", "Seelachs", "Pollock", "Seelachs", "Pollock", "fisch", levels=(("medium", 55), ("well_done", 60)), default="medium", carryover="small"),
    _food("sea_bream", "Dorade", "Sea bream", "Dorade", "Sea bream", "fisch", levels=(("medium", 54), ("well_done", 60)), default="medium", carryover="small"),
    _food("cod", "Kabeljau", "Cod", "Kabeljau", "Cod", "fisch", target=54, carryover="small"),  # US value only
    _food("trout", "Forelle", "Trout", "Forelle", "Trout", "fisch", levels=(("medium", 54), ("well_done", 60)), default="medium", carryover="small"),
    _food("halibut", "Heilbutt", "Halibut", "Heilbutt", "Halibut", "fisch", levels=(("medium", 54), ("well_done", 65)), default="medium", carryover="small"),  # medium is a US value only
    _food("shrimp", "Garnelen", "Shrimp", "Garnelen", "Shrimp", "fisch", target=57, carryover="small"),  # US value only
    _food("lobster", "Hummer", "Lobster", "Hummer", "Lobster", "fisch", target=60, carryover="small"),  # US value only
    _food("scallops", "Jakobsmuscheln", "Scallops", "Jakobsmuscheln", "Scallops", "fisch", target=54, carryover="small"),  # US value only
    # Mince & sausage
    _food("burger", "Burger", "Burger", "Burger", "Burger", "hack", levels=(("rare", 52), ("medium", 58), ("well_done", 68)), default="well_done", carryover="small"),  # Weber value only
    _food("ground_meat", "Hackfleisch", "Ground meat", "Hackfleisch", "Ground meat", "hack", target=70, carryover="small"),
    _food("meatloaf", "Hackbraten", "Meatloaf", "Hackbraten", "Meatloaf", "hack", target=70, carryover="roast"),
    _food("ground_poultry", "Geflügelhack", "Ground poultry", "Geflügelhack", "Ground poultry", "hack", target=74, carryover="small"),  # US value only
    _food("sausage_raw", "Bratwurst (roh)", "Raw sausage", "Bratwurst", "Raw sausage", "hack", target=70, carryover="small"),
    # Custom: any target, no pre-alarm of its own.
    _food(FOOD_CUSTOM_KEY, "Eigene", "Custom", "Eigene", "Custom", "custom"),
)
# fmt: on
FOODS_BY_KEY: Final = {food.key: food for food in FOODS}
FOOD_KEYS: Final = tuple(food.key for food in FOODS)
