"""Base entity for the Inkbird Thermometer integration."""

from __future__ import annotations

from homeassistant.helpers.device_registry import CONNECTION_BLUETOOTH, DeviceInfo
from homeassistant.helpers.entity import EntityDescription
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from .const import CONF_MODEL, DOMAIN, MANUFACTURER, MODEL, model_from_name
from .coordinator import InkbirdCoordinator


class InkbirdEntity(CoordinatorEntity[InkbirdCoordinator]):
    """Common device info; available only while connected."""

    _attr_has_entity_name = True

    def __init__(
        self, coordinator: InkbirdCoordinator, description: EntityDescription
    ) -> None:
        """Initialize the entity."""
        super().__init__(coordinator)
        self.entity_description = description
        address = coordinator.address
        entry = coordinator.config_entry
        # Advertised model (stored by the config flow, else from the title).
        model = entry.data.get(CONF_MODEL) or model_from_name(entry.title) or MODEL
        self._attr_unique_id = f"{address}_{description.key}"
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, address)},
            connections={(CONNECTION_BLUETOOTH, address)},
            manufacturer=MANUFACTURER,
            model=model,
            name=entry.title,
        )

    @property
    def available(self) -> bool:
        """Available only while the thermometer is connected."""
        return self.coordinator.connected
