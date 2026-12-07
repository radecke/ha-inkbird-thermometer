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


def test_card_presets_fixture_matches_integration() -> None:
    """presets.json is presets.as_dict(); keep the file in step."""
    import json

    from custom_components.inkbird_thermometer import presets

    fixture = json.loads((HERE / "fixtures/presets.json").read_text(encoding="utf-8"))
    assert fixture == json.loads(json.dumps(presets.as_dict()))
    assert len(fixture["foods"]) == 58


def test_card_version_matches_manifest() -> None:
    """The resource URL carries the manifest version; the card names its own."""
    import json

    manifest = json.loads(
        (CARD.parents[1] / "manifest.json").read_text(encoding="utf-8")
    )["version"]
    match = re.search(r'const CARD_VERSION = "([^"]+)";', CARD.read_text(encoding="utf-8"))
    assert match, "CARD_VERSION not found in the card"
    assert match.group(1) == manifest
