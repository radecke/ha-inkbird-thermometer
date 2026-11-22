"""Fixtures for the Home Assistant tests.

``tests/test_protocol.py`` needs none of this and also runs with plain
``python3 tests/test_protocol.py``.
"""

from __future__ import annotations

from pathlib import Path
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

# Home Assistant test helpers: ``pytest-homeassistant-custom-component`` up to
# HA 2026.10, ``pytest-homeassistant`` from 2026.11. Install only ONE of them
# per venv (they register overlapping plugins).
try:
    import pytest_homeassistant_custom_component  # noqa: F401
except ImportError:  # pragma: no cover
    try:
        import pytest_homeassistant
        import pytest_homeassistant.common
    except ImportError:
        HAS_HA = False
    else:
        sys.modules["pytest_homeassistant_custom_component"] = pytest_homeassistant
        sys.modules["pytest_homeassistant_custom_component.common"] = (
            pytest_homeassistant.common
        )
        HAS_HA = True
else:
    HAS_HA = True


def pytest_configure(config: pytest.Config) -> None:
    """Fail loudly without a test package (the HA tests would only be skipped)."""
    if not HAS_HA:
        raise pytest.UsageError(
            "No Home Assistant test package installed: install "
            "pytest-homeassistant-custom-component (HA <= 2026.10) or "
            "pytest-homeassistant (HA >= 2026.11), matching the HA version."
        )


ADDR = "A4:C1:38:00:00:01"


if HAS_HA:
    from collections.abc import Generator
    from unittest.mock import patch

    from pytest_homeassistant_custom_component.common import MockConfigEntry

    from custom_components.inkbird_thermometer import coordinator as coord_mod
    from custom_components.inkbird_thermometer.const import DOMAIN
    from homeassistant.core import HomeAssistant

    @pytest.fixture(autouse=True)
    def auto_enable_custom_integrations(enable_custom_integrations):
        """Load custom_components/ in every HA test."""
        yield

    @pytest.fixture
    def bt_deps(hass: HomeAssistant) -> None:
        """Pretend the Bluetooth stack is set up."""
        hass.config.components.add("bluetooth_adapters")
        hass.config.components.add("bluetooth")

    @pytest.fixture
    def entry(hass: HomeAssistant, bt_deps) -> MockConfigEntry:
        """A config entry for one thermometer."""
        e = MockConfigEntry(
            domain=DOMAIN, data={"address": ADDR}, title="INT-11I-B", unique_id=ADDR
        )
        e.add_to_hass(hass)
        return e

    @pytest.fixture
    def no_ble() -> Generator[None]:
        """No Bluetooth stack: the tests drive the coordinator."""
        with (
            patch.object(
                coord_mod.InkbirdCoordinator, "async_start", lambda self: lambda: None
            ),
            patch.object(coord_mod.bluetooth, "async_clear_advertisement_history"),
        ):
            yield
