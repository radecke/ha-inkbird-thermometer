"""Buttons for the Inkbird INT-11I-B: target, timer, alarm acknowledge."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from homeassistant.components.button import ButtonEntity, ButtonEntityDescription
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .coordinator import InkbirdConfigEntry, InkbirdCoordinator
from .entity import InkbirdEntity

PARALLEL_UPDATES = 1


@dataclass(frozen=True, kw_only=True)
class InkbirdButtonEntityDescription(ButtonEntityDescription):
    """Button with its command."""

    press_fn: Callable[[InkbirdCoordinator], Awaitable[None]]


BUTTONS: tuple[InkbirdButtonEntityDescription, ...] = (
    InkbirdButtonEntityDescription(
        key="clear_target",
        translation_key="clear_target",
        press_fn=lambda c: c.async_clear_target(),
    ),
    InkbirdButtonEntityDescription(
        key="start_countdown",
        translation_key="start_countdown",
        press_fn=lambda c: c.async_start_timer(countdown=True),
    ),
    InkbirdButtonEntityDescription(
        key="start_count_up",
        translation_key="start_count_up",
        press_fn=lambda c: c.async_start_timer(countdown=False),
    ),
    InkbirdButtonEntityDescription(
        key="reset_timer",
        translation_key="reset_timer",
        press_fn=lambda c: c.async_reset_timer(),
    ),
    InkbirdButtonEntityDescription(
        key="mute_alarm",
        translation_key="mute_alarm",
        press_fn=lambda c: c.async_acknowledge_alarm(),
    ),
)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: InkbirdConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Set up the buttons."""
    async_add_entities(
        InkbirdButton(entry.runtime_data, description) for description in BUTTONS
    )


class InkbirdButton(InkbirdEntity, ButtonEntity):
    """Sends one command."""

    entity_description: InkbirdButtonEntityDescription

    async def async_press(self) -> None:
        """Send the command."""
        await self.entity_description.press_fn(self.coordinator)
