<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/radecke/ha-inkbird-thermometer/main/custom_components/inkbird_thermometer/brand/dark_logo@2x.png">
    <img alt="Inkbird Thermometer" src="https://raw.githubusercontent.com/radecke/ha-inkbird-thermometer/main/custom_components/inkbird_thermometer/brand/logo@2x.png" width="412">
  </picture>
</p>

# Inkbird Thermometer for Home Assistant

This is a Home Assistant custom integration for the **Inkbird INT-11I-B** Bluetooth meat thermometer. It is also for the INT-11I-B-P and the ISVT-11-B, but these 2 models are not tested (see [Supported devices](#supported-devices)).
It connects through the Bluetooth stack of Home Assistant. Thus it works with a local adapter or with an ESPHome Bluetooth proxy. The integration has these functions:

- **Device functions of the Inkbird app:** the live probe temperature and the batteries, alarms for a target, a range or a lower limit with pre-alarm, the timer, and the device settings (unit, sound, display-off time, calibration, name). An event entity reports the alarms.
- **Cooking session:** the food, the start time, the progress and a temperature curve. The session stays after a disconnect and after a restart.
- **Food list:** 57 cuts in 8 categories, plus *Custom*. Each cut has up to four doneness levels and a pre-alarm that follows the cut.
- **Estimated finish time:** with a forecast curve. An optional oven temperature gives a better estimate.
- **Stall detection** for large cuts, for example brisket or pork shoulder.
- **Cook history:** the integration stores the finished cooks with their curves.
- **Services** to start, change and finish a cook from automations.
- **Lovelace card** `custom:inkbird-cook-card` with a food picker, the running cook, the curve and the timer.
- **Diagnostics** with the decoded state, the session and the last raw frames.

## Contents

- [Installation](#installation)
- [Setup](#setup)
- [Entities](#entities)
- [Services](#services)
- [Cook estimate](#cook-estimate)
- [Card](#card)
- [Supported devices](#supported-devices)
- [Test status](#test-status)
- [Upgrade from 0.5](#upgrade-from-05)
- [Known issues](#known-issues)
- [Troubleshooting](#troubleshooting)
- [Diagnostics](#diagnostics)
- [Tests](#tests)
- [License](#license)

> This project is not affiliated with INKBIRD. INKBIRD does not endorse it.

## Installation

Before you start:

- Home Assistant **2026.5.0** or newer.
- [HACS](https://hacs.xyz) installed (for the HACS way).
- A [Bluetooth](https://www.home-assistant.io/integrations/bluetooth/) setup that works: a local adapter or an ESPHome Bluetooth proxy that supports **active connections**.
- **Close the Inkbird phone app**, or stop Bluetooth on the phone. The thermometer accepts only one Bluetooth connection at a time.

### HACS (recommended)

1. In HACS, search for **Inkbird Thermometer**.
2. Download the integration.
3. Restart Home Assistant.

### HACS custom repository (fallback)

If the HACS search does not find the integration yet, do these steps:

1. In HACS, open the menu → **Custom repositories**.
2. Add `https://github.com/radecke/ha-inkbird-thermometer` with type **Integration**.
3. Download **Inkbird Thermometer**.
4. Restart Home Assistant.

### Manual

1. Copy `custom_components/inkbird_thermometer` into your `config/custom_components/` folder.
2. Restart Home Assistant.

### Uninstall

CAUTION: Delete the thermometer only if you do not want to keep its data. The deletion also deletes the stored session and the cook history.

1. For each thermometer, select **Settings → Devices & services → Inkbird Thermometer → ⋮ → Delete**.
   When you delete the last thermometer, the integration removes the Lovelace resource of the card automatically.
2. Remove the cards of this type from your dashboards.
3. In **HACS**, open *Inkbird Thermometer* and select **⋮ → Remove**.
   If you installed the integration manually, delete `config/custom_components/inkbird_thermometer`.
4. Restart Home Assistant.

## Setup

1. Make sure that the thermometer is on.
2. Go to **Settings → Devices & services**. Home Assistant discovers the thermometer and shows it there.
   If the thermometer does not show, select **Add integration → Inkbird Thermometer**.
3. Click **Add**.
4. Confirm the discovery.

The device keeps its advertised name (for example `INT-11I-B`), so the entity IDs start with `…int_11i_b_`.
The integration connects each time when the thermometer advertises, and it connects again after a disconnect.

The thermometer switches off automatically approximately 12 minutes after you clear the target, also when Home Assistant is connected. With a target, it stays on.

## Entities

The entity IDs below use the device name `INT-11I-B`. Home Assistant shows temperatures in its unit system. The services always take °C.

| Group | Entities |
|---|---|
| Temperature | `sensor.…_temperature` (probe, °C) |
| Alarm | `number.…_target_temperature`, `number.…_lower_limit`, `select.…_alarm_mode` (`off`, `target`, `range`, `low`), `number.…_pre_alarm` (1–140 °C before the target, `0` = off), `button.…_clear_target`, `button.…_mute_alarm` |
| Alarm status | `binary_sensor.…_target_reached`, `…_too_cold`, `…_over_temperature`, `…_pre_alarm_active`, `…_probe_battery_alarm` |
| Alarm event | `event.…_alarm` fires `target_reached`, `too_cold`, `pre_alarm`, `over_temperature`, `timer_done`, `probe_battery_low` and `stall` |
| Cooking session | `sensor.…_cook_progress` (percent), `sensor.…_cook_start`, `sensor.…_food`, `sensor.…_doneness`, `number.…_oven_temperature` (0–300 °C, available while a cook runs. Set the minimum value to clear it) |
| Finish time | `sensor.…_estimated_finish` (timestamp, has a value only in the state `estimate`), `sensor.…_cook_eta` (see [Cook estimate](#cook-estimate)) |
| Timer | `number.…_timer_duration` (1–1439 minutes), `button.…_start_countdown`, `button.…_start_count_up`, `button.…_reset_timer`, `sensor.…_timer_end`, `binary_sensor.…_timer_running`, `binary_sensor.…_timer_alarm` |
| Device | `sensor.…_probe_battery`, `sensor.…_station_battery`, `binary_sensor.…_connected`, `select.…_display_unit`, `switch.…_sound`, `select.…_display_off_after`, `number.…_calibration` (−7…+7 °C), `text.…_device_name` |
| Disabled by default | `binary_sensor.…_probe_connected`, `binary_sensor.…_probe_charging`, `binary_sensor.…_station_charging`, `sensor.…_probe_signal` |

If the thermometer is off, most entities are `unavailable`. These entities stay available: *Connected*, *Timer duration*, *Cook start*, *Food*, *Doneness* and *Cook ETA*. *Oven temperature* stays available while a cook runs.

`sensor.…_food` shows one of the 57 foods of the list or `custom`. Cooks that start in the Inkbird app can also show `ribs` and `shellfish`. The pre-alarm of a food of the list defaults to the carry-over distance of the cut (3, 7 or 6 °C before the target). Meat keeps rising after you take it off the heat.

## Services

All services take the thermometer (device or entity) as target.

### `inkbird_thermometer.start_cook`

Starts a new cook.

| Field | Description |
|---|---|
| `food` | Food of the list, for example `beef_steak`. Do not use it together with `food_index` or `doneness` |
| `doneness_level` | `rare`, `medium_rare`, `medium` or `well_done`. Default: the default level of the food |
| `target` | Target temperature, °C. Necessary for `target` and `range` unless you give `food` |
| `low` | Lower limit, °C. Necessary for `range` and `low` |
| `mode` | `target`, `range` or `low`. Default: `range` with `target` and `low`, `low` with only `low`, otherwise `target` |
| `pre_alarm` | Whole °C before the target, 0–140 (`0` = off). Only for target mode |
| `oven_temperature` | Optional oven temperature, °C, 30–300. It gives a better finish time. You can change it later with `number.…_oven_temperature` |
| `food_index`, `doneness` | Old fields of the Inkbird app. They still work (see [Upgrade from 0.5](#upgrade-from-05)) |

Without `target`, the integration uses the temperature of the food and the doneness level.

```yaml
# Beef steak, medium rare: 48 °C, the pre-alarm 3 °C before it (the carry-over of a small cut)
action: inkbird_thermometer.start_cook
target:
  device_id: <your thermometer>
data:
  food: beef_steak
  doneness_level: medium_rare
```

### `inkbird_thermometer.update_cook`

Changes the alarm of the **running** cook. It does not start a new cook. The session, the curve, the food and the oven temperature stay. All fields are optional. A field that you do not give keeps its value. Without a running cook, the service gives an error.

| Field | Description |
|---|---|
| `target` | Target temperature, °C |
| `low` | Lower limit, °C |
| `mode` | `target`, `range` or `low` |
| `pre_alarm` | Whole °C before the target, 0–140 (`0` = off). Only for target mode |

```yaml
action: inkbird_thermometer.update_cook
target:
  device_id: <your thermometer>
data:
  target: 62
  pre_alarm: 5
```

### `inkbird_thermometer.finish_cook`

Removes the target and the alarm (same as the *Clear target* button) and ends the session. The integration adds the finished cook to the cook history.

```yaml
action: inkbird_thermometer.finish_cook
target:
  device_id: <your thermometer>
```

## Cook estimate

`sensor.…_cook_eta` shows the state of the finish time estimate.

| State | Meaning |
|---|---|
| `estimating` | The probe has not yet risen by 6 °C and settled. There is no finish time yet |
| `estimate` | A finish time exists (`sensor.…_estimated_finish`). The attribute `forecast` has the predicted curve |
| `stall` | The core temperature is in a plateau, as is usual for large cuts. No finish time shows |
| `done` | The probe reached the goal. The state stays when the temperature falls again |
| `unreachable` | The temperature rise flattens at or below the goal, or the time is too uncertain. There is no finish time |

An oven temperature (service field or `number.…_oven_temperature`) gives a better estimate. The integration stores each finished cook with its curve in the cook history. Nothing learns from the history yet. If no new estimate is possible, the integration keeps the last estimate for a maximum of 30 minutes.

The integration fires the `stall` event on `event.…_alarm` one time per cook.

## Card

The integration includes the card `custom:inkbird-cook-card`. With dashboards in storage mode, the integration registers the card resource automatically. With dashboards in YAML mode, add `/inkbird_thermometer/inkbird-cook-card.js` as a `module` resource yourself.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/radecke/ha-inkbird-thermometer/main/docs/card-running-dark.png">
  <img alt="Cook card during a real cook: Pulled pork, target 95 °C, 90.2 °C core, done at 14:21, 27 min remaining (oven-based), progress 95 %, oven 120 °C, running for 5 h 24 min, smoothed temperature curve with gridlines, target line and dashed forecast to the finish" src="https://raw.githubusercontent.com/radecke/ha-inkbird-thermometer/main/docs/card-running-light.png" width="100%">
</picture>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/radecke/ha-inkbird-thermometer/main/docs/card-start-dark.png">
  <img alt="Cook card start view: category list (Recent, eight food groups, Custom temperature), Beef and Veal with nine cuts, Beef steak selected, doneness row with medium 55 °C, oven switch, Start button with the summary" src="https://raw.githubusercontent.com/radecke/ha-inkbird-thermometer/main/docs/card-start-light.png" width="100%">
</picture>

*Real cook (6 December 2026): pork shoulder as pulled pork, target 95 °C, oven 120 °C, probe start 5.8 °C, 6 h 7 min. The image shows the cook 5 h 24 min after the start. Simulated: the finish time and the forecast (calculated from the recorded readings, not stored during the cook), the battery levels, and the probe reading in the start view. The images come from the card in this repository with the default theme of Home Assistant.*

**Add the card:**

1. Open the dashboard and select **⋮ → Edit dashboard**.
2. Click **Add card** and search for **Inkbird**. If the card does not show, reload the browser one time.
3. In the visual editor, select the thermometer. If you keep the field empty, the card uses the only thermometer.

As an alternative, choose **Manual** and enter the YAML:

```yaml
type: custom:inkbird-cook-card
device_id: <device id>   # or: entity: sensor.int_11i_b_temperature
```

The card shows these elements:

- **Without a cook:** a food picker with the categories, a search, a *Recent* list of the last 4 starts, and a *Custom temperature* view. Choose the food and the doneness level, set an optional oven temperature and select **Start**.
- **Running cook:** food, target, progress, **Running for**, **Done at**, **Remaining**, the temperature curve with the forecast, the pre-alarm, the doneness zones and the stall band. Drag over the curve to read a value. A **Settings** section changes the alarm of the running cook. **Mute alarm** and **Finish cook** are at the bottom.
- **Plateau:** During a stall, the card shows *not before* with the last finish time and *at least* with the time left, or **Stall** if no time is known.
- **Timer:** a collapsed section with the device timer (**Count down**, **Count up**, **Reset**).
- **Language and units:** the card uses the language of Home Assistant (English or German, other languages show English) and its unit system (°C or °F).

The card uses the websocket commands `inkbird_thermometer/presets`, `inkbird_thermometer/session` and `inkbird_thermometer/recent` of the integration.

## Supported devices

| Model | Status |
|---|---|
| INT-11I-B | Tested (one unit: station firmware V1.1.4, probe firmware v1.1.4) |
| INT-11I-B-P | **Untested**. According to the Inkbird app (2.1.19), it uses the same protocol |
| ISVT-11-B | **Untested**. According to the Inkbird app (2.1.19), it uses the same protocol |

The integration reads the model from the advertised Bluetooth name. Feedback on the untested models is welcome through [issues](https://github.com/radecke/ha-inkbird-thermometer/issues).

## Test status

| Status | What |
|---|---|
| **Tested on the device** (one INT-11I-B, station/probe firmware V1.1.4 / v1.1.4, Home Assistant 2026.11.2, card on an iPad) | With pre-releases up to 0.4.0: probe temperature, target and alarm, pre-alarm, calibration, display unit, sound, timer, the alarm event, display-off time, the alarm status bits. Card: start with a preset, start with an oven temperature, the finish time, *done*, **Mute alarm**, **Finish cook**. The cook history record. The automatic registration of the card resource |
| **Unit-tested only** | Stall detection, the oven-based estimate, the restore of the session after a restart, the card in °F, the card editor, a start with lower limit only, *Custom* mode, the forecast curve, `update_cook`. 0.6: the food picker of the card, the recent starts, the free pre-alarm value. 0.7: the food list of 57 cuts, the pre-alarm that follows the cut, `start_cook` with `food` and `doneness_level`, the migration of old food keys, and the new running view of the card. **None of the changes of 0.6 and 0.7 ran on the device.** The device has not yet confirmed that it accepts pre-alarm values other than 5, 10, 20 and 30 °C. The estimate without oven temperature (one real water test, simulations) |
| **Untested** | INT-11I-B-P and ISVT-11-B, several thermometers in one installation, dashboards in YAML mode |

Functions that are not in the row *Tested on the device* are not tested on a real device. On Home Assistant 2026.5 (the minimum version), only the automated tests ran. See [Known issues](#known-issues).

## Upgrade from 0.5

Versions 0.6 and 0.7 change some entities, states and service fields. Check your automations, scripts, dashboards and template sensors. If you upgrade from 0.5, do the steps below one time. Then reload the browser to load the new card.

- **`select.…_pre_alarm` is now `number.…_pre_alarm`.** The integration removes the old select when it starts. The pre-alarm is a free value: 0 (off) or 1–140 °C, not only 5, 10, 20 and 30 °C. Change each call of `select.select_option` with `option: "10"` to `number.set_value` with `value: 10`. The option `off` becomes `0`. The services `start_cook` and `update_cook` still accept the old values `off`, `5`, `10`, `20` and `30`.
- **The options of `sensor.…_food` change.** 57 foods by cut replace the 26 foods of the Inkbird app. Change each automation, script and template that compares the state. These keys have a new name:

  | Old key | New key |
  |---|---|
  | `beef`, `steak` | `beef_steak` |
  | `chicken`, `poultry` | `chicken_whole` |
  | `lamb` | `lamb_rack` |
  | `hamburger` | `burger` |
  | `pork` | `pork_chop` |
  | `turkey` | `turkey_whole` |
  | `beef_brisket` | `brisket` |
  | `poultry_mince` | `ground_poultry` |
  | `pork_shoulder` | `pulled_pork` |
  | `bbq_ribs` | `spareribs` |
  | `sausage` | `sausage_raw` |
  | `roast` | `roast_beef` |

  The foods `ribs` and `shellfish` have no successor. They stay as readable states, and the card does not offer them. Old entries in the cook history and in the recent starts load with the new names.
- **The doneness names are English** in German and in English (`rare`, `medium rare`, `medium`, `well done`). The states of `sensor.…_doneness` keep their keys. The card does not offer `blue_rare` and `medium_well` any more.
- **The food `steak` (index 8) is gone.** A `start_cook` call with `food_index: 8` gives an error: use `1`.
- **`start_cook` has the new fields `food` and `doneness_level`.** The old fields `food_index` and `doneness` still work. Do not mix them with `food`.
- **The default pre-alarm follows the cut** (3, 7 or 6 °C before the target) for a food of the list. In 0.5, it was off.
- **New card views.** The card has a new food picker and a new running view.

The unique IDs of all other entities, the events and the services do not change.

## Known issues

- The pre-alarm works only in target mode, as in the Inkbird app. `start_cook` and `update_cook` do not accept a pre-alarm with a range or a lower limit only. The card hides the pre-alarm in these modes.
- The device works in whole °F. The integration rounds temperatures in °C to the nearest °F, so the shown value can differ slightly (37 °C → 99 °F → 37.2 °C).
- The permitted target range of the device is unknown. The entities accept 0–150 °C.
- It is not tested if the Inkbird app can connect while Home Assistant is connected.
- Several thermometers in one Home Assistant installation are untested. The services and the card take a `device_id`.
- A probe that lies on a hot grate, or that is warm before you put it into the food, can reach the goal early or distort the first estimate.
- When the fire stops on a large cut, the integration can detect a short false stall. The card then shows *Estimating* while the meat cools.
- The count-up timer starts to count again after a Home Assistant restart or a reconnect.
- To mute a timer that rings without a running cook, open the *Timer* section of the card first.

## Troubleshooting

**The thermometer does not show in Home Assistant.**
Make sure that the thermometer is on and in range of a Bluetooth adapter or proxy that accepts connections. Close the Inkbird phone app. Then follow the steps in [Setup](#setup). If the thermometer still does not show, add it with **Add integration → Inkbird Thermometer**.

**Most entities are `unavailable`.**
The integration connects when the thermometer advertises. Make sure that the thermometer is on and in range. The *Connected* sensor shows the connection.

**A command fails.**
The error text names the cause. The diagnostics have the last error codes.

**The card does not show.**
With dashboards in YAML mode, add the card as a `module` resource yourself (see [Card](#card)). After the installation, reload the browser one time.

**Debug logging.**
Add this to `configuration.yaml`, then restart Home Assistant:

```yaml
logger:
  logs:
    custom_components.inkbird_thermometer: debug
```

Use `info` instead of `debug` to see the connection messages without the frame data.

## Diagnostics

Select **Settings → Devices & services → Inkbird Thermometer → ⋮ → Download diagnostics**. The file has the connection state, the decoded values, the device info, the cooking session, the cook history size and the last raw payloads. It redacts the Bluetooth addresses. Attach it to an [issue](https://github.com/radecke/ha-inkbird-thermometer/issues).

## Tests

Run `python3 tests/test_protocol.py` for the protocol tests without Home Assistant. For the full suite, install the Home Assistant test helpers (`pytest-homeassistant-custom-component` up to Home Assistant 2026.10, `pytest-homeassistant` from 2026.11) and run `pytest` from the repository root. The card tests need Node.js.

## License

MIT
