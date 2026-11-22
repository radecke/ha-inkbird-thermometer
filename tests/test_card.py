"""Runs the cook card's node-based tests (skipped without node)."""

from __future__ import annotations

from pathlib import Path
import re
import shutil
import subprocess

import pytest

NODE = shutil.which("node")
HERE = Path(__file__).resolve().parent
CARD = HERE.parent / "custom_components/inkbird_thermometer/www/inkbird-cook-card.js"


@pytest.mark.skipif(NODE is None, reason="node not installed")
def test_card_syntax() -> None:
    subprocess.run([NODE, "--check", str(CARD)], check=True)


@pytest.mark.skipif(NODE is None, reason="node not installed")
def test_card_cook_flow() -> None:
    """Idle -> start payloads, custom mode, running view, alarm, finish, offline."""
    out = subprocess.run(
        [NODE, str(HERE / "card_cook_test.mjs")],
        check=True,
        capture_output=True,
        text=True,
        timeout=60,
    )
    # The scenario count grows with the card; any count, but all OK.
    assert re.fullmatch(r"\d+ scenarios OK\n", out.stdout), out.stdout
