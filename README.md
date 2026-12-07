<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/radecke/ha-inkbird-thermometer/main/custom_components/inkbird_thermometer/brand/dark_logo@2x.png">
    <img alt="Inkbird Thermometer" src="https://raw.githubusercontent.com/radecke/ha-inkbird-thermometer/main/custom_components/inkbird_thermometer/brand/logo@2x.png" width="412">
  </picture>
</p>

# Inkbird Thermometer for Home Assistant

This is a Home Assistant custom integration for the **Inkbird INT-11I-B** Bluetooth meat thermometer. It is also for the INT-11I-B-P and the ISVT-11-B, but these 2 models are not tested (see [Supported devices](#supported-devices)).
It connects through the Bluetooth stack of Home Assistant. Thus it works with a local adapter or with an ESPHome Bluetooth proxy. The integration has these functions:

- **Device functions of the Inkbird app:** the live probe temperature and the batteries, alarms for a target, a range or a lower limit with pre-alarm, and the food and doneness presets. It also has the timer, the acknowledgement of alarms, the device settings (unit, sound, display-off time, calibration, name), the alarm status bits, and an event entity for notifications.
- **Cooking session:** the food, the start time, the start temperature, the progress and a temperature curve with one value per minute. The session stays after a disconnect and after a restart.
- **Own food list:** 57 cuts in 8 categories, from beef and pork to fish and sausage, plus *Custom*. Each cut has up to four doneness levels with English names (`rare`, `medium rare`, `medium`, `well done`).
- **Pre-alarm:** A free value from 1 to 140 °C before the target (`number.…_pre_alarm`). For a food of the list, the default follows the cut, because meat keeps rising after you take it off the heat.
- **Estimated finish (ETA):** The states are `estimating`, `estimate`, `stall`, `done` and `unreachable`. The integration gives an estimate when the probe temperature has risen and settled. When no new estimate is possible, it keeps the last estimate for a while. If the oven temperature is above the goal, a restart of Home Assistant removes a kept estimate that is not a Newton estimate. The state is then `estimating` until new readings arrive.
- **Oven temperature and Newton model:** If you give an optional oven (chamber) temperature, the estimate uses Newton's law of heating. This also applies when the oven is hotter than the goal.
- **Calm finish time:** The finish time does not jump with each reading. It is the median of the recent estimates. A new goal restarts the median. A restart of Home Assistant keeps it. During a plateau of the core temperature, the card shows *not before* with the last finish time, and *at least* with the time left. This is the last estimate, not a guarantee: the real finish can be earlier.
- **Curve model without oven temperature:** If there is no oven temperature, the integration calculates from the readings where the curve becomes flat. Thus the finish time is not too early when the rise becomes slower. If the curve becomes flat at or below the goal, or if the time is too uncertain, the state is `unreachable` with the reason. The integration then shows no wrong time.
- **Stall detection** for large cuts, for example brisket or pork shoulder. The integration confirms a stall after a plateau of the core temperature and fires a `stall` event one time per cook. A slow cooling is no stall.
- **Cook history:** The integration stores the finished cooks with their curves. These records are the basis to learn cook times later.
- **Forecast curve:** When an estimate exists, `sensor.…_cook_eta` contains the predicted curve to the finish. This curve uses the same model as the finish time: a straight line, Newton's approach to the oven temperature, or the fitted curve. The card shows it as a dashed line after the measured curve.
- **Services** `start_cook` / `update_cook` / `finish_cook`: Automations can start a cook with food, doneness, target, range or lower limit, pre-alarm and oven temperature. Automations can also change the alarm of a running cook and not start a new cook.
- **Lovelace card** `custom:inkbird-cook-card`: The card has a food picker with categories, a search and a *Recent* list. The running view shows rolling values, a smoothed curve with gridlines, the forecast, the stall band and the doneness zones. You can scrub the curve to read any value. Every running cook has settings and a running time. The card remembers the last custom settings of each thermometer. It also has the device timer and a visual editor. The card is in English or German and shows °C or °F. The integration registers the card automatically (for dashboards in storage mode).
- **Diagnostics** with the decoded state, the session and the last raw frames. The integration is built to the Gold level of the Home Assistant integration quality scale (self-assessed).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/radecke/ha-inkbird-thermometer/main/docs/card-running-dark.png">
  <img alt="Cook card during a real cook: Pulled pork, target 95 °C, 90.2 °C core, done at 14:21, 27 min remaining (oven-based), progress 95 %, oven 120 °C, running for 5 h 24 min, smoothed temperature curve with gridlines, target line and dashed forecast to the finish" src="https://raw.githubusercontent.com/radecke/ha-inkbird-thermometer/main/docs/card-running-light.png" width="100%">
</picture>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/radecke/ha-inkbird-thermometer/main/docs/card-start-dark.png">
  <img alt="Cook card start view: category list (Recent, eight food groups, Custom temperature), Beef and Veal with nine cuts, Beef steak selected, doneness row with medium 55 °C, oven switch, Start button with the summary" src="https://raw.githubusercontent.com/radecke/ha-inkbird-thermometer/main/docs/card-start-light.png" width="100%">
</picture>

*Real cook (6 December 2026): pork shoulder as pulled pork, target 95 °C, oven 120 °C, probe start 5.8 °C, 6 h 7 min. The image shows the cook 5 h 24 min after the start. Simulated: the finish time and the forecast (calculated from the recorded readings, not stored during the cook), the battery levels, and the probe reading in the start view. The images come from the card in this repository with the default theme of Home Assistant.*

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

## Test status

| Status | What |
|---|---|
| **Tested on the device** (one INT-11I-B, station/probe firmware V1.1.4 / v1.1.4, Home Assistant 2026.11.2, card on an iPad) | With pre-releases 0.1.1–0.3.0: probe temperature, a target with the alarm (set and clear), pre-alarm, calibration, display unit, sound, countdown timer, the alarm event, display-off time (the device applies it after approximately 30 s), the alarm status bits. With 0.4.0 (pre-release): connection in approximately 7 s after power-on (one measurement). Card: start with a preset, start with an oven temperature, change of the oven temperature, *Estimating* before the rise, the finish time after the rise, *done · time*, **Mute alarm** from the card, **Finish cook**. The cook history record. The automatic registration of the card resource |
| **Unit-tested only** | Stall detection and confirmation, the Newton (oven-based) estimate, the held estimate, the reaction to a probe pull, the restore of the session after a restart, cooks of 10 minutes or longer (`complete`), the card in English and in °F, the card editor, the timer in the card, a start with lower limit only, remembered doneness, chart marks, press-and-hold steppers, *Custom* (own target) mode. 0.5.0: the forecast curve, the pre-alarm line, `update_cook` and the *Settings* of a running cook in the card. Since 0.5.0: the Newton estimate with an oven above the goal, scrubbing of the curve. 0.6: the settings and the running time in the card for a cook of a preset food, the food picker of the card (groups, search, **Recent**, *Custom* view), the free pre-alarm value (`number.…_pre_alarm`, 1–140 °C, also the unit option °F), the list of recent starts (websocket `inkbird_thermometer/recent`), the removal of the retired *steak* entry, the pre-alarm in whole °C in the card in °F, the calm finish time (median), the stall confirmation, and *not before* / *at least* in the card. 0.7: the own food list of 57 cuts, the English doneness names, the pre-alarm that follows the cut, `start_cook` with `food` and `doneness_level`, the migration of old food keys, and the new running view of the card (rolling values, the smoothed curve with gridlines, the stall band and the doneness zones, the folding oven stepper, the animations). **None of the changes of 0.6 and 0.7 ran on the device.** The device has not yet confirmed that it accepts pre-alarm values other than 5, 10, 20 and 30 °C. The curve model without oven temperature (one real water test, simulations) |
| **Untested** | INT-11I-B-P and ISVT-11-B, several thermometers in one installation, dashboards in YAML mode |

Functions that are not in the row *Tested on the device* are not tested on a real device. On Home Assistant 2026.5 (the minimum version), only the automated tests ran. See [Known issues](#known-issues).

> This project is not affiliated with INKBIRD. INKBIRD does not endorse it.

## Features

The entity IDs below use the device name `INT-11I-B`.

### Cooking

| Entity | Description |
|---|---|
| `sensor.…_temperature` | Probe temperature in °C. The device sends it every few seconds |
| `number.…_target_temperature` | Target (upper) temperature, °C, step 1. A change keeps a running range and the pre-alarm, food and doneness of the running cook |
| `number.…_lower_limit` | Lower limit, °C. With a running target, the lower limit makes a range. Without a running target, it makes an alarm for the lower limit only |
| `select.…_alarm_mode` | `off` / `target` / `range` / `low` (mode byte 00 / 10 / 11 / 01). When you change it from `off` to a mode, it uses the last temperatures again |
| `number.…_pre_alarm` | Alarm this many °C before the target: a whole number from 1 to 140, `0` = off. The entity is in °C. It is a distance, so it has the device class `temperature_delta`: the unit system of Home Assistant does not convert it, but a unit that you set in the entity options (°F) converts it as a distance (×1.8, no +32). The device holds the distance in whole °F (the integration rounds °C to the nearest °F, for example 7 °C → 13 °F). If the device reports a distance that is not a whole °C, the entity shows the rounded value. For target mode only. If a range or a lower limit only is running, the integration does not accept a value other than `0` (as in the Inkbird app). Whether the device accepts a value that the app does not offer (the app offers 5, 10, 20, 30 °C) is not yet tested on the device |
| `button.…_clear_target` | Removes the target (same as `finish_cook`) |
| `binary_sensor.…_target_reached`, `…_too_cold`, `…_over_temperature`, `…_pre_alarm_active` | Alarm status bits of the device (`ff03`) |
| `event.…_alarm` | Fires `target_reached`, `too_cold`, `pre_alarm`, `over_temperature`, `timer_done`, `probe_battery_low` when the related status bit changes to on. Bits that are already on when the connection starts do not fire. The entity also fires `stall` (from the integration, not from the device) a maximum of one time per cook, when the cook first enters the stall. See [Stall](#stall) |
| `button.…_mute_alarm` | Acknowledges the active alarms on the device (temperature, pre-alarm, probe battery, timer). If no alarm is known, it sends the temperature acknowledgement |

### Cooking session

| Entity | Description |
|---|---|
| `sensor.…_cook_progress` | Percent from the start temperature to the goal, 0–100 (see below). Unknown without a session |
| `sensor.…_estimated_finish` | Timestamp when the probe will reach the goal (see below). Has a value only when `…_cook_eta` is `estimate` |
| `sensor.…_cook_eta` | ETA state (enum): `estimating`, `estimate`, `stall`, `done`, `unreachable`. `unreachable` means that there is no time. The curve becomes flat at or below the goal, or the goal comes so late that the time is too uncertain (see the curve model). In this state, the attributes are `method` `curve`, `asymptote`, and `reason` `level` / `late`. When there is a state, the attribute `risen` is present. It tells if the probe rose by 6 °C and changes one time per cook. In state `estimate`, the attributes are `method` (`line` / `newton` / `curve`, with `asymptote` for `curve`) and `forecast` (see below). After the probe first reached the goal, the attribute `reached_at` gives the ISO time of that event. Unknown without a session or in lower-limit-only mode |
| `number.…_oven_temperature` | Oven (chamber) temperature of the running cook. Range 0–300 °C (32–572 °F). **To clear it, set the minimum value (0 °C / 32 °F).** The integration does not accept values between the minimum and 30 °C (86 °F) and shows an error (no oven). A value of 30–300 °C sets the oven temperature. The session keeps the value. The integration never sends it to the thermometer. Available only when a session runs |
| `sensor.…_cook_start` | Timestamp when the session started |
| `sensor.…_food` | Food of the session (enum: the 57 foods of the list, `custom`, and `ribs` and `shellfish` for a cook that the device reports from the Inkbird app. See [Foods](#foods)) |
| `sensor.…_doneness` | Doneness (enum: `blue_rare`, `rare`, `medium_rare`, `medium`, `medium_well`, `well_done`). The integration offers `rare`, `medium_rare`, `medium` and `well_done`. `blue_rare` and `medium_well` stay readable for a cook from the Inkbird app. Unknown for foods with one target and for custom targets |

The integration uses separate enum sensors, not attributes of the progress sensor. Thus each value has its own history and translated states. You can use each value directly in automations and conditions.
*Cook start*, *Food*, *Doneness* and *Cook ETA* stay available when the thermometer is off. *Oven temperature* stays available while a cook session runs. The ETA comes from the session: `done` stays `done`, and a `stall` stays. Without new readings, the integration keeps the last estimate for a maximum of 30 minutes. Then the state is `estimating`. *Cook progress* and *Estimated finish* must have the connection, because they use the temperature.

**Forecast (`forecast` attribute of `…_cook_eta`):** The attribute has 13 points `[unix seconds, °C]`. The points have equal time steps from the newest point of the per-minute curve to the estimated finish. The last point is the goal. The shape is the model of the estimate: `line` is a straight line. `newton` is the exponential approach to the oven temperature, `T(t) = T_oven − (T_oven − T₀)·e^(−t/τ)`. τ has the value that makes the curve meet the goal at the finish. The attribute is present only in state `estimate`, also for a held estimate.

The values are **always °C**, also if Home Assistant uses °F. Home Assistant does not convert attributes, but the card converts them. The attribute changes a maximum of one time per minute (with a new curve point or a new finish). It is **excluded from the recorder** (`_unrecorded_attributes`). A predicted curve has no value in the history. If the recorder kept it, the recorder would store each new curve as a new attributes row. Each change is still a state write. Thus, during an estimate, `…_cook_eta` writes approximately **one state row per minute** to the recorder. All these state rows use the same small attributes row.

**Pre-alarm:** `number.…_pre_alarm` shows the value that the device reports (`0x24`), not the value that the integration sent. The session also stores it (`pre_alarm` in °C, websocket `inkbird_thermometer/session`). Thus the value is known again after a restart, before the device answers.

### Foods

The integration has its own list of **57 foods** in 8 categories, by cut, and *Custom*. It does not use the 26 foods of the Inkbird app any more. The device always gets *Custom* with the target in whole °F (the integration sends the food and the doneness level only to its own session and history).

| Category | Foods |
|---|---|
| Beef & Veal (9) | beef steak, roast beef, beef pot roast, boiled beef (tafelspitz), brisket, pulled beef, veal steak, veal roast, veal shank |
| Pork (12) | pork tenderloin, pork chop, pork loin roast, pork neck, pork roast, crackling roast, pork belly, spareribs, pulled pork, cured smoked pork loin (kassler), fresh ham, precooked ham |
| Poultry (6) | chicken breast, chicken thigh / drumstick / wing, whole chicken, turkey breast, turkey leg, whole turkey |
| Duck & Goose (5) | duck breast, duck legs, whole duck, goose breast, whole goose |
| Lamb (3) | lamb rack / loin / chops, leg of lamb, lamb shoulder |
| Game (5) | roe deer, red deer saddle, red deer roast, wild boar saddle, wild boar roast / leg |
| Fish & Seafood (12) | fish (general), salmon, tuna, pike-perch, pollock, sea bream, cod, trout, halibut, shrimp, lobster, scallops |
| Mince & Sausage (5) | burger, ground meat, meatloaf, ground poultry, raw sausage |

The temperatures follow German kitchen values. Where a source gives a range, the list uses the lower limit, rounded to whole °C. The doneness levels have **English names in both languages**: `rare`, `medium rare`, `medium`, `well done`. A food has up to four levels (in rising order, each with its °C and the whole °F that the device gets) and a default level. A food with **one target** (for example brisket, 85 °C) has no levels. The websocket command `inkbird_thermometer/presets` gives the list (see [Websocket API](#websocket-api)).

**Pre-alarm with carry-over:** Meat keeps rising after you take it off the heat. The default pre-alarm of a food is its **carry-over distance** below the target: **3 °C** for small cuts (steaks, chops, fillets, breasts, fish), **7 °C** for roasts and large cuts, **6 °C** for whole birds. A pre-alarm that you give wins over the default. `0` means off. *Custom* has no default pre-alarm. The device takes the pre-alarm and the target in whole °F. For example, 44 °C is sent as 111 °F (43.9 °C).

**Old foods:** A food or doneness that the device reports from a cook that you start in the Inkbird app maps to the closest food of the list (for example the app's *beef* to `beef_steak`, *pork shoulder* to `pulled_pork`). *Ribs* and *shellfish* have no successor. They keep their old names as readable states, and the card does not offer them. Old entries in the recent starts and in the cook history load with the new names. The stored records are not rewritten.

### Recent starts

The integration remembers the last 4 different `start_cook` calls of each thermometer, newest first. A call with the same settings as an earlier one moves to the front and does not make a duplicate. The integration records every call that the device accepts, from the card or from an automation. A call that fails is not recorded. The list stays after a restart (`.storage/inkbird_thermometer.<entry_id>.recent`) and is removed with the entry.

Each item has `food` (key), `doneness` (key, or `null` for custom and for foods without a doneness choice), `custom` (for custom only: `mode`, `target`, `low`, `pre_alarm`, °C), `oven_temperature` (°C or `null`) and `at` (UTC time of the start). The websocket command `inkbird_thermometer/recent` gives the list (see [Websocket API](#websocket-api)). The card uses it for its *Recent* list.

**Units:** Home Assistant shows the temperature entities in its unit system. If you use °F, you see °F, and the number entities take °F. The services (`start_cook`) always take °C.

### Timer

| Entity | Description |
|---|---|
| `number.…_timer_duration` | Minutes (1–1439) for the start buttons. Home Assistant keeps the value. Always available |
| `button.…_start_countdown`, `button.…_start_count_up` | Start a timer on the device with that duration |
| `button.…_reset_timer` | Stops and resets the timer |
| `sensor.…_timer_end` | Timestamp when a running countdown ends |
| `binary_sensor.…_timer_running`, `…_timer_alarm` | Timer status bits |

### Device

| Entity | Description |
|---|---|
| `sensor.…_probe_battery`, `sensor.…_station_battery` | Percent (diagnostic) |
| `binary_sensor.…_probe_connected`, `…_probe_charging`, `…_station_charging`, `…_probe_battery_alarm` | Status bits. `…_probe_connected`, `…_probe_charging` and `…_station_charging` are disabled by default |
| `select.…_display_unit` | °C / °F on the station's display (config) |
| `switch.…_sound` | Buzzer on/off (config) |
| `select.…_display_off_after` | 5, 10, 30, 60, 90 or 120 s (config, the list of the Android app) |
| `number.…_calibration` | Probe offset −7…+7 °C, step 1 (config) |
| `text.…_device_name` | Name stored on the device, max. 28 bytes UTF-8 (config) |
| `sensor.…_probe_signal` | RSSI of the probe in dBm. The integration reads it one time per connection (diagnostic, disabled by default) |
| `binary_sensor.…_connected` | On when the integration is connected **and** authenticated. Always available |

Home Assistant shows the station firmware as the software version of the device. The probe firmware is in the diagnostics.
If the thermometer is not connected, these entities stay available: *Connected*, *Timer duration*, *Cook start*, *Food*, *Doneness* and *Cook ETA*. *Oven temperature* stays available while a cook session runs. All other entities are unavailable. After a reconnect, they show only new values.

## Upgrade from 0.5

Versions 0.6 and 0.7 change some entities, states and service fields. Check your automations, scripts, dashboards and template sensors. If you upgrade from 0.5, do the steps below one time. Then reload the browser to load the new card.

- **`select.…_pre_alarm` is now `number.…_pre_alarm`.** The integration removes the old select when it starts. The pre-alarm is a free value: 0 (off) or 1–140 °C, not only 5, 10, 20 and 30 °C. Change each call of `select.select_option` with `option: "10"` to `number.set_value` with `value: 10`. The option `off` becomes `0`. The services `start_cook` and `update_cook` still accept the old values `off`, `5`, `10`, `20` and `30`. The device is not yet confirmed to accept other values (see [Test status](#test-status)).
- **The options of `sensor.…_food` change.** 57 foods by cut replace the 26 foods of the Inkbird app (see [Foods](#foods)). These keys have a new name: `beef` and `steak` are now `beef_steak`, `chicken` is `chicken_whole`, `lamb` is `lamb_rack`, `hamburger` is `burger`, `pork` is `pork_chop`, `turkey` is `turkey_whole`, `beef_brisket` is `brisket`, `poultry` is `chicken_whole`, `poultry_mince` is `ground_poultry`, `pork_shoulder` is `pulled_pork`, `bbq_ribs` is `spareribs`, `sausage` is `sausage_raw` and `roast` is `roast_beef`. Change each automation, script and template that compares the state. The foods `ribs` and `shellfish` have no successor. They stay as readable states, and the card does not offer them. Old entries in the cook history and in the recent starts load with the new names. The integration does not rewrite stored records.
- **The doneness names are English** in German and in English (`rare`, `medium rare`, `medium`, `well done`). The states of `sensor.…_doneness` keep their keys. The card does not offer `blue_rare` and `medium_well` any more. A food has up to four levels.
- **The food `steak` (index 8) is gone.** A `start_cook` call with `food_index: 8` gives an error: use `1`. A running cook or a stored session with `steak` shows `beef_steak`. The `food` of old entries in the cook history stays `steak`.
- **`start_cook` has the new fields `food` and `doneness_level`** (see [Services](#services)). The old fields `food_index` and `doneness` still work. Do not mix them with `food`.
- **The default pre-alarm follows the cut** (3, 7 or 6 °C before the target) for a food of the list. In 0.5, it was off.
- **New card views.** The card has a new food picker and a new running view. A running cook of any food has settings and a running time.

The unique IDs of all other entities, the events and the services do not change.

## Services

### `inkbird_thermometer.start_cook`

Target: the thermometer (device or one of its entities).

| Field | Description |
|---|---|
| `target` | Target (upper) temperature, °C. Necessary for `target` and `range` |
| `low` | Lower limit, °C. Necessary for `range` and `low` |
| `mode` | `target`, `range` or `low`. Default: `range` with `target` and `low`, `low` with only `low`, otherwise `target` |
| `pre_alarm` | A whole number of °C before the target, 0–140 (`0` = off). Default: with `food`, the carry-over distance of the food (3, 7 or 6 °C), for target mode. Otherwise the default is off. The old values `off`, `5`, `10`, `20`, `30` (also as text) still work. For target mode only. With a range (`mode: range`, or `target` and `low` without a mode) or a lower limit only (`mode: low`, or `low` alone), the integration does not accept a value other than off, as in the Inkbird app |
| `food` | Food of the list (key, see [Foods](#foods)), for example `beef_steak`. Not together with `food_index` or `doneness` |
| `doneness_level` | Level of the food: `rare`, `medium_rare`, `medium` or `well_done`. Default: the default level of the food. A food with one target and *Custom* take no level. Without `target`, the integration uses the temperature of the level. A `target` other than the level's clears the level (the target is yours) |
| `food_index` | Old way: food of the Inkbird app, 0–30 (0 veal steaks, 1 beef, 2 chicken, … 25 venison chops, 26 custom, … 30 beef ribs). Default 26. Index 8 (steaks) gives an error: use 1 (beef). See [Foods](#foods) |
| `doneness` | Doneness of the Inkbird app, 0–5 (blue rare, rare, medium rare, medium, medium well, well done → bytes 00/01/03/05/07/0a). Default: the default of the food (5, well done). 0 for custom |
| `oven_temperature` | Optional oven (chamber) temperature, °C, 30–300. The new session stores it (the integration does not send it to the device). It lets the integration use the Newton estimate. You can change it later with `number.…_oven_temperature` |

**Foods of the list (`food`):** Without `target`, the integration uses the temperature of the level (or the one target of the food) and sends it to the device as *Custom* in whole °F. `pre_alarm` is the default of the food unless you give it (`0` = off, explicitly). The card sends `food` and `doneness_level` only, and `pre_alarm` never, so the default applies.

**Old presets (`food_index` 0–25):** Without `target`, the integration uses the temperature of the app for the food and doneness. If `target` is equal to the °C value of the preset, the integration replaces it with the exact °F value of the preset. The card sends this °C value. Thus the device gets the same value as from the app. For example, 195 °F shows as 91 °C, and 91 °C would become 196 °F. If you give no `target`, a doneness that the food does not have causes an error. The integration sends other targets without a change.

```yaml
action: inkbird_thermometer.start_cook
target:
  device_id: <your thermometer>
data:
  target: 57
  low: 50
  pre_alarm: 5
```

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

Changes the alarm of the **running** cook: target, lower limit, mode, pre-alarm. It uses the same frames as `start_cook`, but it does not start a new cook. The start time, start temperature, curve, stall state and history stay. The estimated finish and the progress use the new goal. Food, doneness and oven temperature stay.

All fields are optional. A field that you do not give keeps the running value. This is the value of the device. After a restart, before the device answers, it is the value of the session. If you change to `range` without `low`, the integration uses the last known lower limit. Without `mode`, a `low` in target mode or a `target` in lower-limit-only mode makes a range (as with `start_cook`). If the `mode` does not use a given value, the integration does not accept the call. It never ignores the value silently.

`mode: low` sets the pre-alarm to off, because the pre-alarm warns before a target. This is the same as at the start. The integration calculates the values when it sends the command. If an `update_cook` waits in the queue behind a `finish_cook` or `start_cook`, the integration does not accept it (*No cooking session is running.*). Thus it does not arm the device again and does not change the new cook. If you raise the goal above the current temperature, a `done` cook runs again. Without a running cook, the service gives an error.

| Field | Description |
|---|---|
| `target` | Target (upper) temperature, °C |
| `low` | Lower limit, °C |
| `mode` | `target`, `range` or `low` |
| `pre_alarm` | A whole number of °C before the target, 0–140 (`0` = off). It is not yet confirmed that the device accepts values other than 5, 10, 20 and 30. The old values `off`, `5`, `10`, `20`, `30` still work. For target mode only. With a range or a lower limit only, the integration does not accept a value other than off. If a cook changes to a range (or lower limit only) and the call does not name `pre_alarm`, the integration sets the pre-alarm to off |

```yaml
action: inkbird_thermometer.update_cook
target:
  device_id: <your thermometer>
data:
  target: 62
  pre_alarm: "5"
```

### `inkbird_thermometer.finish_cook`

Removes the target and alarm (same as the *Clear target* button) and ends the session.

## Cooking sessions

- **Start:** A session starts when the device acknowledges a target and no session runs. The target can come from the service `start_cook`, the target or lower-limit numbers, the alarm-mode select, or the device after the connection. `start_cook` always starts a new session, also when a session runs. Only the answer of the device to that command starts the session, not the target that the integration reads when it connects. If `start_cook` does not operate correctly, no new session starts. If the answer of the device arrives late, the running session only takes its values (target, food, doneness). A change of the target with the number entity keeps the running session and its start.
- **Re-started in the Inkbird app:** If a cook is `done` and the goal changes to at least 10 °C above the current temperature, the old session ends (history). Then a new session starts. A food change alone, or the same goal again, only updates the session. The integration never takes changes from Home Assistant (target, lower limit, alarm mode, pre-alarm, `start_cook`, clear) as a restart in the app. If you raise the goal of a done cook from Home Assistant, the cook stays. Only its state is no longer `done`.
- **Stored:** The session stores the start time, start temperature, mode, target, lower limit, food, doneness, pre-alarm, oven temperature and the time when the probe first reached the goal (`reached_at`). It also stores the per-minute curve, the stall state (with the number of minutes of the running stall confirmation), the buffer of the finish-time median (smoothing) and the "not before" bound (`finish_at_least`). The other stored values are the last valid estimate (held ETA) and the last reading. The file is `.storage/inkbird_thermometer.session.<entry_id>`, so the session stays after a disconnect and after a restart. The integration writes these changes at once: session start, session end, target and oven changes, and the moment when the probe reaches the goal. It writes new curve points, start-temperature changes and the held estimate a maximum of one time per minute. When the integration unloads, it writes all data at once, also the current minute. Thus a reload or a removal never restores an old state.
- **Start temperature:** This is the probe reading when the session starts (the first reading, if no reading was known yet). Until the probe rose by 6 °C, each lower reading decreases the start temperature to the lowest reading. This is for a cook that started before the probe was in the cold food. "Risen" means that a **per-minute curve point** (minute mean, see Curve) is 6 °C above the start temperature or above the lowest curve point so far. The higher of these 2 values applies. The same rule applies live and after a restart, because both use the curve. Thus the integration sees the rise at the latest when the minute of the rise is complete. After the rise, the cook stays risen. The integration writes these changes with the curve (a maximum of one time per minute).
- **Probe in the station:** When the probe is in the station (charging status bit), the session, the ETA and the curve ignore the readings. The same applies when the device sends no value.
- **End:** A session ends when the device acknowledges *no* target: `finish_cook`, *Clear target*, alarm mode `off`, or no reported target after a reconnect (for example, if you cleared the target on the station).

**Goal and progress:** The **goal** (`T_goal`) is the end point for progress and ETA. It is not always the target. In target mode, the goal is the target. In range mode, the goal is the **lower limit**. Lower-limit-only mode has no goal. Progress is `(T − T_start) / (T_goal − T_start)`, clamped to 0–100 %. The food is ready when it is in the range, so 100 % means "in range". The card shows this explicitly. If a session started at or above its goal, it shows 0 % until the probe reaches the goal, and then 100 %.

**Curve:** The integration calculates the mean of the readings of each minute of the session as one point. The point has the offset of the minute start from the session start in seconds and the mean in °C, rounded to 0.1. A minute becomes a point when the first reading of a later minute arrives. When the session ends, the integration adds the current minute. Minutes without readings (thermometer off, probe in the station) have no point. The curve has a maximum of 1440 points (24 h). After that, the integration deletes the oldest points. When a new session starts, the integration clears the curve and the in-memory readings of the ETA. These readings are the last 30 minutes. A disconnect keeps them, but a restart deletes them.

**ETA state** (`sensor.…_cook_eta`), in this order of priority:

| State | When |
|---|---|
| `done` | The probe reached the goal. The first reading at or above the goal sets this state. The state **stays** also if the temperature decreases again (resting). If you raise the goal above the current temperature, the state clears |
| `stall` | The cook is in a confirmed stall (no new time shows). This also applies directly after a restart. While the last finish time from before the stall is still ahead, the attribute `finish_at_least` holds it (not recorded). The card shows it as *not before*. The attribute is absent otherwise. The attribute `raw_finish` (also not recorded) is the unsmoothed estimate before the median, while there is an estimate |
| `estimate` | The integration calculated a new finish time (`…_estimated_finish`, attribute `method` = `line`, `newton` or `curve`). Or, after the rise, the integration **keeps the last valid estimate** (same finish time and method), because it cannot calculate a new estimate at the moment. It keeps the estimate for a maximum of **30 minutes** after the reading that the estimate came from |
| `estimating` | Before the probe rose by **6 °C**. After the rise, until the probe is settled and the rate has its first minute of readings (see the 6 °C rule below). The attribute `risen` distinguishes these 2 cases. Also when the probe is in the station, or when there is no new estimate for more than 30 minutes |
| `unreachable` | No time, from the curve model (only without an oven temperature). `reason` `level`: the curve becomes flat at or below the goal (*Levelling off at ≈ 69.6 °C – target likely out of reach*). `reason` `late`: the asymptote is above the goal, but so near that the time is too uncertain (*Target very late – time can't be estimated*). Attribute `asymptote` (°C) |

In these cases, the integration makes no new estimate, and the held estimate shows (if one exists):

- There are no readings or too few readings: less than 1 minute or fewer than 3 readings in the 5-minute window (for example, after a restart).
- The newest reading is older than **5 minutes** (thermometer off or out of range).
- A drop disturbs the readings (probe pulled or re-seated, see below).
- A stall confirmation runs.
- The rate is 0 or negative.
- The result is not finite or is more than **24 hours** in the future.

The session stores the held estimate. After a restart, the held estimate shows at once if it is younger than 30 minutes and its finish time is not past. There is one exception. If an oven temperature above the goal is set, the integration drops a held `line` or `curve` estimate at the restart. The card then shows *Estimating* until 60 seconds of new readings are available. After that, the estimate uses Newton. A held `newton` estimate shows at once. When the goal or the oven temperature changes, the integration deletes the held estimate.

The 6 °C rule: In the first minutes, the probe settles into the food, and the rate gives little information about the rest of the cook. The rise uses the readings: **two readings in a row** at or above **max(start temperature, lowest minute mean so far) + 6 °C**. The rule uses two readings, so one noisy reading does not count. The lowest minute mean uses only complete minutes. Thus a jump in the first minute (probe put into hot food: 22 → 35 °C) raises the base to the mean of that minute. The rise must then be 6 °C more than that. After a restart, the session has the rise point, or the integration finds it again on the curve.

**Steady rise (fast path):** If the rise shows no step, the probe counts as settled at the rise reading, and the rate starts there. "No step" means:

- Take the increases per minute since the start. The current partial minute counts from 20 s of readings, but not for the largest increase.
- The first increase at 90 % of the largest increase is the top.
- A minimum of two increases follow the top.
- The top and all increases after it are at or above **75 % of the largest increase**. The comparison is with the largest increase, not with the neighbour. Thus the tail of a step cannot pass minute by minute. This tail decreases steadily, faster or slower for different probes.
- The newest two increases are also between 60 % and 2.5 times the increase before them.

Before the top, all values are permitted (a lag in cold food). The first estimate then comes 1 minute after the rise (`ETA_MIN_SPAN`), or when the steadiness becomes visible. In a live cook (start 22.12 °C, +3.1 / +2.8 / +2.5 °C a minute), this is approximately 3½ minutes after the start, not 5 minutes as before. A curve like a steak (5 °C, a minute of lag, then 5 °C/min) gets it in the first half of the cook. A fast rise of 2–4 °C/min can miss the fast path when its minutes scatter. The probe then settles 40–60 s later. In all other cases, the settling rule below applies.

In a simulation grid (steps of 8–20 °C at 0–290 s with time constants of 40–80 s, then 0.2–1 °C/min), no first estimate had a rate above 1.5 times the true rate. With a time constant of 100 s, this can occur. It can also occur with reading noise of 0.1 °C on a rise of 0.2 °C/min, because the first rate uses only 1 minute of readings.

**Settling (after a step):** After a jump, the reading approaches its level exponentially (time constant approximately 40–60 s). A jump occurs at the start or after flat minutes, each time when you put the probe into hot food. The tail of this approach would look like a rise. Thus the rate starts at the end of the first minute, at or after the rise minute, where the per-minute increase **no longer decreases and is no jump**. The increase is per minute of time between the curve points. The conditions are:

- In two minutes in a row, each increase is between **60 %** and **2.5 times** the increase before it.
- The smallest of these three increases is at least 60 % of the largest increase. A slow tail (time constant 70–100 s) passes the neighbour test, but not this level.

A flat minute, or a minute with a temperature decrease, before the rise never meets these conditions, because the jump after it is a step. If the temperature decreases after the rise, the minute meets the conditions. This has no bad effect, because a negative rate gives no estimate. The settling occurs at the latest 10 minutes after the rise (by time, also across a gap from a reconnect). The tail of a jump decreases to 22–37 % per minute and stays out.

A steady rise keeps its increase also when the minutes scatter. In a live water test (2.32 / 1.86 / 2.28 / 1.59 / 2.0 °C per minute), the probe settled in the rise minute, and the first estimate came 1 minute after it. With simulated i.i.d. scatter of ±30 %, the probe settles within 2 minutes of the rise in 98 % of the cases. With ±40 %, it settles in approximately 89 % of the cases (the live data scattered approximately ±20 %). The test must have three minutes of curve before it, so a rise in minute 2 counts from minute 3.

After a jump, the integration waits until the tail ends. In simulations, a jump at the start or after 2–4 flat minutes, with a rise of 0.2–1 °C/min after it, settles 5½–7½ minutes after the jump. The first rate is then within 2 % of the true rate. If a probe stays flat after the jump, it reaches only the 10-minute backstop, and then there is no rate in any case. The rate counts only readings from that point. The peak rate (stall, Newton) counts only curve points from there.

The first estimate comes 1 minute later. Until then, the state is `estimating`, without the *(after +6 °C rise)* note in the card. The first estimates use 1–5 minutes of readings and can move more than later estimates, especially on slow cooks. The session stores the point. While the point is still open, the session also stores the unrounded minute means. Thus a restart during the settling gives the same decision as live. An older store uses the curve, rounded to 0.1 °C, with a tolerance for this rounding.

**Straight line (`line`):** An ordinary least-squares line through all temperature readings of the **last 5 minutes** after the rise gives the rise rate `r`. The device sends a reading every few seconds. Newton uses the same rate. The estimate is `t_last + (T_goal − T_last) / r`, counted from the newest reading and rounded to the full minute. The integration does not count from the fitted line, because that line would be late by half the window. There is no minimum rate: a slow rise gives a late finish time. Beyond 24 hours, there is no new estimate.

There is no smoothing other than the regression: a change of the heat shows fully after 5 minutes and to 50 % after approximately 2.5 minutes. The integration keeps the readings in memory only. A disconnect keeps them. After a restart, the estimate must have 1 minute of new data. During that time, the held estimate shows (see the exception for an oven temperature above the goal).

**Probe pulled or re-seated:** A reading more than **2.5 °C** below the highest reading before it starts a drop. The drop counts as a **pull** in one of these cases:

- It goes deeper than **5 °C**.
- It rebounds: half of it comes back within 60 s of its lowest reading (a re-seated probe).
- It stays below the earlier level for more than 2 minutes (out of the food, moved).

While the drop is below the earlier level, the integration treats it as a pull. A shallow dip that comes back slowly is no pull. It only enters the rate, and the time moves later within one 5-minute window. In 0.5.0b5, the integration took such a dip for a pull. In a live water test with the stove set lower, the temperature dipped 3.3 °C in 35 s and was back near its level in 47 s. The integration then ignored the rate for 12 minutes.

After a pull, the rate ignores all readings until **7 minutes** after its lowest reading (rebound settling). Then the rate must have a **full 5-minute window** of readings. Until then (approximately 12–13 minutes after a short pull), the integration keeps the last estimate from before the pull. The integration can make an estimate from the first lower reading, before it identifies the drop. It deletes such an estimate in the same way. This estimate can show for one or two readings.

The curve model also excludes the pull: the minutes from its start until it returns near the earlier level, plus 5 minutes of rebound. The integration finds these minutes in the raw readings, because a 20-second dip is not visible in the minute means. The curve model keeps its asymptote while a pull is open. In simulations of a 4 °C re-seat dip and of 10 minutes out of the food (37 °C and 20 °C air), the estimate stayed within 2 minutes. The exception was the first 2 minutes of the pull, before it was 2.5 °C deep.

**Oven temperature, Newton (`newton`):** A piece of meat in an oven heats according to Newton's law, `dT/dt = (T_oven − T) / τ`. It heats fast at first and then slower and slower towards the oven temperature. A straight line through the current rate is then too optimistic. The estimate uses `τ = (T_oven − T) / r` and `remaining = τ · ln((T_oven − T) / (T_oven − T_goal))` (`r` as for the straight line) if all these conditions are true:

- An oven temperature is set (service field or number).
- The oven temperature is **above the goal**.

The estimate uses Newton from the first estimate on. It does not wait for the rise to become slower. The rate `r` is the current rate of the last 5 minutes. For the same rate, Newton is never earlier than the straight line. While the rise is still speeding up, the estimate is later than the real finish. It becomes accurate when the rise slows down.

Newton stays while the oven temperature stays set and above the goal. If you clear the oven temperature, or set it to the goal or lower, the integration uses the straight line (and later the curve model) again. A result more than 24 hours in the future, or intermediate values that are not finite or not positive, give no new estimate.

**Without an oven temperature, curve (`curve`):** This model uses the same law, but the oven temperature is unknown. The integration fits the per-minute curve since the settling to `T = A − (A − T₀)·e^(−t/τ)`. The asymptote `A` is free (least squares: for each `A`, a straight line through `ln(A − T)`). The integration searches `A` up to 300 °C, a maximum of one time per minute. This takes approximately 8 ms for a full day of curve. The integration uses the model only when **all** these guards are true:
- Three fits: one on the curve up to now, and two without the newest 3 and 6 minutes. Each fit uses at least **6** curve minutes since the settling, so the newest fit uses at least 12. With fewer points, `A` of the water test jumped 270 → 135 → 108 → 79 °C.
- These three fits agree on the time to the goal within **20 %**. `A` and `τ` compensate each other, so the time is the value that must be stable.
- The fitted span is at least **0.15 τ**. Otherwise `A` is still a guess.
- Each fitted `A` is a maximum of **300 °C**. A straight rise has no curvature, so there is no fit. To change to a time, each `A` must also be above the goal (see below for an `A` near the goal).
- No stall: during a stall, the stall shows. **After a stall, the integration fits only the curve after the stall end** (the plateau does not obey Newton's law), with the same guards. No oven temperature is given. If one is given, Newton with the given value has priority.
- A pulled probe: the integration excludes the drop until the curve returns to its earlier level (plus a minute).

There is a small hysteresis. `curve` starts from the second minute in a row in which all guards are true. It stays until the guards are not true for three minutes in a row. The time shown is **never shorter than the time of the straight line**. If the time of the line is later, the integration shows that time (still as `curve`). Near the end, the two times become equal. The attribute `method` is then `curve` (recorded, it changes approximately one time per cook), with `asymptote` (the fitted `A`, °C, not recorded). The card shows *(curve)* below the time, and the forecast curve uses the fitted `A`.

The integration stores nothing new for the model. After a restart, it fits the model again from the stored curve. The session stores only the end of a stall.

**Model change, and the goal near the asymptote (0.5.0b5):** The fits must agree to change **to** the model, but not to stay on it. Near the goal, the time is so sensitive to `A` that the fits never agree on it. A live test (water on a low stove, goal 70 °C, `A` decreased from 79 to 71 °C) changed line → curve → line → curve → line. When the model is active, it uses the newest fit. There are 2 exceptions. A fit whose `A` jumps by more than 3 °C against the model counts only from the third such minute in a row (heat set higher). Also, the model does not use a new fit while a drop of the readings is open.

**`unreachable`**: The state is `unreachable` when `A` is at or below the goal (*levelling off*). It is also `unreachable` when the time is too uncertain. For this test, the integration calculates the relative change of the time to the goal if `A` were lower by its uncertainty. The uncertainty is the median of the disagreement of the three fits over the last 10 minutes, at least 0.1 °C. It does not count while `A` increases, because then the goal comes sooner. If the relative change is one third or more, the state is `unreachable`. Below 15 %, the state changes back to a time.

The state is never `unreachable` before the fit covers one time constant, because before that, `A` is uncertain for each cook. In the low-stove replay, there was one method change (line → curve at 20:41). Then the state was *very late* from 20:51 to the end, when the fits were 1.4–4.5 °C apart (`A` ≈ 70.9 °C). Simulated sous-vide baths 0.5–2 °C above the goal get a time and are never `unreachable`. **For sous-vide, still enter the bath temperature as the oven temperature.** Newton with a known oven temperature has priority and is exact.

The session stores the state of the model (on the curve, `unreachable`, the recent disagreement, the pulls), so a restart does not change it. The finish shown changes a maximum of one time per minute. The rate changes with each reading, and before this rule, the time moved by a minute or two every few seconds. The later time of the line is the minimum for the time of the curve only up to 1.5 times the time of the curve. A rate that collapses (for example, a pulled probe in its first seconds) is not a slower cook.

**Validated only on one real water test and on simulations, not on meat.** Water test (55 °C goal, reached 18:38:18): `curve` from 17 minutes after the start (4 before the goal). From then on, each estimate was within 1 minute (the straight line gave 18:40). The simulated Newton cooks were a pork shoulder (120 °C, τ 3 h) and a sous-vide cook (56 °C, τ 25 min). At half the cook, they were within a few minutes, where the line was 20–45 minutes early. On the shoulder, `curve` becomes active after approximately 40–50 minutes and does not change back.

A simulated brisket with a 3 h stall was within approximately 10 minutes after the stall most of the time (the line up to 36 minutes early). Single estimates were later where the time of the noisy line was later (it is the minimum). These simulations obey Newton's law exactly, and this favours the model. Before a stall, the model cannot know that a stall comes, so it is too early, like the line. Real meat heats in an S shape (lag, then approach). The oven temperature is reliably known from the curve only after several time constants. In an S-curve simulation, the model never became active (the line stays).

### Stall

Large cuts (brisket, pork shoulder) cook at a low temperature for a long time. They plateau for hours between approximately 60 and 85 °C while moisture evaporates from the surface. During that plateau, an ETA from the rate has no meaning. Thus the integration detects the plateau and shows `stall`, not a time.

The rates come from the per-minute curve: the least-squares slope over the last **10 minutes** (at least 9 minutes covered). The **peak rate** is the highest such 10-minute slope of the cook. Only windows that start at or after the first curve point 6 °C above the start temperature count, so probe settling and insertion do not count. Windows with a drop of more than 2.5 °C, plus the 10 minutes after it, also do not count (probe pulled and re-seated, rebound). The integration keeps the mean temperature of that window with the peak rate (`T_peak`).

- **Enters** when all of these conditions are true on **10 consecutive curve minutes** (confirmation). A short, clear dip of the plateau does not stop the confirmation. A dip minute has a 10-minute rate between −0.07 and −0.025 °C/min. The one minute before a dip (rate between −0.025 and −0.01 °C/min, if the next minute is a dip minute) and the first minute after a dip also count. A confirmation may contain at most **8** such minutes in all. One more starts it over. After a dip, the stall starts only when the rate is back at 0 °C/min or higher and the last 4 minutes rise by at most 0.04 °C/min (a fall that turns into a steady rise passes the plateau band, but it is no plateau). If the 10th minute is not yet that far, the integration waits one minute and then starts over. Without a dip, the stall starts at −0.01 °C/min or higher. A slow cooling, with or without noise, is no stall: a minute between −0.025 and −0.01 °C/min that is not the one minute before a dip, or a rate below −0.07 °C/min, starts the confirmation over, and a cooling never gets back to 0 °C/min. A confirmation is pending for at most 10 minutes. During the confirmation, the integration keeps the last estimate, shows no `stall` and fires no event. After a restart of Home Assistant, the confirmation goes on (the dip count is stored):
  - The food is one of `brisket`, `pulled_pork`, `spareribs`, `roast_beef`, `ribs`, `fresh_ham`, `turkey_whole`, `pulled_beef`, `beef_pot_roast`, `pork_roast`, `crackling_roast`, `pork_belly`, `custom`.
  - 60 °C ≤ T ≤ 85 °C (latest minute), and the goal is at least **5 °C** above T. This excludes sous-vide and cooks close to their goal.
  - Peak rate ≥ 0.1 °C/min.
  - Plateau: the current 10-minute rate is below **1/3** of the peak, below **0.05 °C/min** and at least **−0.01 °C/min**. Also, T is within **1 °C** of the highest curve point since a reference point. The reference point is the last drop of more than 2.5 °C (probe re-seated: compared with its new level) or the 6 °C rise, whichever is later. A probe that cools (resting) is no stall.
  - With an oven temperature: the current rate is below **1/2** of the rate that Newton's law expects at T, `peak × (T_oven − T) / (T_oven − T_peak)`. Normal heating that becomes slower towards the oven temperature is no stall.
  - No drop of more than 2.5 °C between two curve points in the 10-minute window (probe pulled or re-seated).
- **Leaves** (hysteresis) in these cases: The current rate is **0.1 °C/min** or more. Or, with an oven temperature, the current rate is at least **0.7** of the Newton rate above (it entered below 0.5). T is above 85 °C (or below 60 °C), or more than **1.5 °C** below the highest curve point (same maximum as above). The food is no longer a large cut. The session ends. While the 10-minute window touches a drop of more than 2.5 °C or the 10 minutes after it (probe pulled and re-seated), the stall stays.
- The stall is stricter than "slower than at the peak": it must be an absolute plateau (below 0.05 °C/min). A stall that still increases by 3–6 °C per hour shows as a (long) estimate, not as `stall`. The integration can detect a stall only while readings arrive.
- `event.…_alarm` fires `stall` **a maximum of one time per cook**, when the integration confirms the first stall. A later plateau in the same cook shows the `stall` state again but fires no event. The end of a stall fires nothing. A plateau shorter than the confirmation does not count (no event, `stall_seen` in the history stays `false`). The integration examines the state and the confirmation count one time per complete minute and stores them with the session. Thus a restart does not fire the event again.

**Stall notification** (example). Change the entity IDs and the notify action to your values. `state_translated` gives the name of the food (for example, *Beef brisket*), not its key `brisket`:

```yaml
triggers:
  - trigger: state
    entity_id: event.int_11i_b_alarm
conditions:
  - condition: state
    entity_id: event.int_11i_b_alarm
    attribute: event_type
    state: stall
actions:
  - action: notify.notify
    data:
      message: >
        Stall: {{ state_translated('sensor.int_11i_b_food') }} at
        {{ states('sensor.int_11i_b_temperature') }} °
```

### Cook history

When a session ends (finished, cleared, or replaced by a new `start_cook`), the integration adds a record to `.storage/inkbird_thermometer.<entry_id>.cooks`. The record has these fields: `started`, `ended` (ISO, the time of the **last reading**, not of the finish), `duration_s` (`ended − started`), `time_to_goal_s` (`reached_at − started`, or `null`), `food` and `doneness` (preset keys or `null`), `mode`, `target`, `low`, `oven_temperature`, `start_temperature`, `reached_goal` (goal reached, or curve / last reading at the goal), `complete`, `stall_seen`, and the `curve` (`[[offset_s, °C], …]`). The integration does not store cooks with fewer than 5 curve points (accidental starts) or a second record with the same `started`. It keeps a maximum of 200 records and deletes the oldest. Only records with `complete: true` (goal reached and at least 10 minutes long) are intended as real cooks to learn from. The history is the basis to learn cook times for each food later. **Nothing learns from it yet** (the planned minimum of 5 complete cooks per food is a placeholder). Diagnostics show the number of records and the last record without its curve. If you remove the integration, it deletes the history.

## Card

The integration includes the cook card `custom:inkbird-cook-card`.

**Resource:** With dashboards in storage mode (the default), the integration registers the card as a Lovelace resource automatically (`/inkbird_thermometer/inkbird-cook-card.js?v=<version>`). The integration updates the resource with each version. If somebody deleted the resource, the integration adds it again when you add a thermometer. When you remove the last thermometer, the integration removes the resource. Ignored discoveries do not count. With dashboards in YAML mode, add that URL as a `module` resource yourself.

**Add the card:**

1. Open the dashboard.
2. Click **⋮ → Edit dashboard** (pencil).
3. Click **Add card**.
4. Search for **Inkbird**. The card shows as *Inkbird Thermometer – Cook card*.
   If the card does not show, reload the browser one time after the installation.
5. In the visual editor, select the thermometer (device picker, limited to Inkbird thermometers).
   If you keep the field empty, the card uses the only thermometer.
6. As an alternative to the visual editor, choose **Manual** and enter the YAML:

```yaml
type: custom:inkbird-cook-card
entity: sensor.int_11i_b_temperature   # or: device_id: <device id>
```

| Option | Description |
|---|---|
| `device_id` | Optional. The thermometer device (the visual editor sets this value). |
| `entity` | Optional. The temperature sensor of the device. This is the older way to select the device. If both are set, `device_id` has priority. |

Without `entity`/`device_id`, the card uses the only configured thermometer. It finds the other entities of the device through the entity registry, so renamed entity IDs continue to work.

- **Header:** current temperature, connection, probe battery and station battery.
- **No session:** The card shows a category list on the left, the foods of the category in the middle, and the settings of the cook on the right. A narrow card shows the list, the details of the food and the custom values one after the other, with a **Back** button, and keeps **Start** at the bottom.
  - **Categories:** **Recent**, the eight categories of the list (*Beef & Veal*, *Pork*, *Poultry*, *Duck & Goose*, *Lamb*, *Game*, *Fish & Seafood*, *Mince & Sausage*) and **Custom temperature**. Names and members come from the integration. The card has an icon for each category and for each food. Each tile shows the **full name** of the cut, the temperature or the range, and the number of doneness levels (for example *44–60 °C · 4 doneness levels*, or only *80 °C*). The detail, the **Start** button and the cook view use the **short name** (for example *Beef steak*). The tile shows the level that you last used for the food in this browser (browser local storage). The browser stores it when you start a cook, not when you only tap a level.
  - **Search:** The magnifier in the header opens a search field. The search covers all groups. It finds the full and the short names in German and in English. It ignores case and umlauts. The hits show their group and, for an older name, *found as …*. Without a hit, the card points to **Custom temperature**. On a narrow card, the search field is above the categories.
  - **Doneness:** A food with several levels shows a large read-out and the four levels (*rare*, *medium rare*, *medium*, *well done*) with their temperature. Levels that the food does not have are hatched and cannot be chosen. The card preselects the default level of the food (or the one that you remembered). A food with **one target** shows no level row: the line says *Target* and the value (for example *85 °C*).
  - **Oven (optional):** A switch and a stepper (−10/−5/+5/+10, 30–300 °C, in °F 86–572). The start value is the oven of the newest recent start that had an oven, else 160 °C. The card sends the value as `oven_temperature`.
  - **Start:** The button shows what the card sends (for example *Beef · Medium rare · 54 °C* and *Oven 160 °C*). Locked, it names what is missing (*Choose a food*, *Choose doneness*). **Start** calls `start_cook` with food, doneness and the preset temperature.
  - **Recent:** The last 4 different starts of the integration (`inkbird_thermometer/recent`). A tap on an entry takes over food, doneness (or the custom values) and oven. **Start** stays a separate tap. The list changes without a reload when a cook starts, also from an automation.
  - **Custom temperature:** The modes are **Target**, **Range** (**Lower limit** and **Upper limit**) and **Lower limit only** (`mode: low`, no target, no pre-alarm). Each mode has a short explanation. The temperature bar shows the handles. A tap on the bar moves the nearest handle. A drag moves it. The values are whole degrees. The −5/−1/+1/+5 buttons stay for fine adjustment. A tap changes the value one time. To repeat the change, press and hold the button. A scroll that starts on a button changes nothing. The **pre-alarm** is a distance of 1–140 °C below the target (a switch, a stepper and its own handle on the bar). It is at most the target minus 1. It is available with **Target** only. In the other modes the switch is locked, and the card sends the pre-alarm as off. The card starts with the last custom settings of this thermometer. The integration stores them when you start a custom cook or change it with `update_cook`. Thus they stay after a restart and are the same in each browser. Before the first custom cook, the card uses the defaults.
- **Running:** The card shows these elements:
  - Food, doneness, target (or range), and a progress bar from the start temperature to the goal. The doneness name shows only while the target is still the one of that doneness. If you change the target, or run with a lower limit only, the name goes and the food name stays.
  - **Running for** (next to **Done at** and **Remaining**, in the same size and format): the time since the start, with the start time of day below it (for example *since 08:29*). It shows during the whole cook, also when the cook is done, when the goal cannot be reached, and with a lower limit only (then without **Done at** and **Remaining**). It updates at least every minute.
  - **Done at** (estimated finish) and **Remaining**. The card shows long remaining times as h:mm. While the state is `estimating`, the card shows *Estimating*. Before the rise, *(after +6 °C rise)* shows below it (+11 °F in °F). During the stall, the card shows *not before* and a time under **Done at**, and *at least* and a duration under **Remaining**, with the hint *Core temperature plateau, takes longer*. While no such time is known, the card shows **Stall** under **Remaining** and a dash under **Done at**. Below the time, *(oven-based)* shows when the Newton model is in use, and *(curve)* shows with the curve model.
  - The oven (`number.…_oven_temperature`) as a switch and a stepper (−10/−5/+5/+10) that folds away with the switch. Switching on sets the usual oven value, switching off clears it. The note *(oven-based)* under **Remaining** follows the switch at once.
  - The temperature curve since the start (history and live values, drawn as SVG). The card smooths the curve in the display only, and the line does not overshoot. The big number, the forecast, the value under your finger and the recorded history stay as they are. Faint horizontal gridlines with labels help to read it. The lines that would touch the target, the pre-alarm or the baseline are left out.
    - The target is a dashed line with a label. A range is a band in the success colour of the theme with dashed edges. A lower limit is a dashed line with a label.
    - In target mode with a pre-alarm, a thin dashed line in the warning colour of the theme shows target − pre-alarm, with the label *Pre-alarm 49 °C*. With a pre-alarm, the target label is above its line and the pre-alarm label is below its own line.
    - The labels are at the left edge, away from the newest point, and never on top of each other.
    - **Stall band:** While the integration reports the stall (`sensor.…_cook_eta` in state `stall`), a light band marks that time on the chart, labelled *Stall*. The card reads the periods from the history of that sensor, so the band also shows after a reload. It starts when the integration confirms the stall.
    - **Doneness zones:** For a food with several doneness levels, a narrow strip at the right edge of the chart shows the zones (*rare*, *medium rare*, *medium*, *well done*). The level of the cook shows in bold.
    - When an estimate exists, the forecast shows as a thinner, faded dashed continuation of the curve. A small *now* tick shows where the measurement ends. While the cook runs (not when it is done), a *now* dot shows on the newest reading.
    - The time axis then ends at the finish, but a maximum of two times the elapsed cook time (at least 30 minutes) after now. If the card limits the axis, it cuts the dashed line there and ends it with an arrow. The right label then shows *→ finish time*, not the time of the edge. The axis keeps that end when the estimate changes to the stall or to *Estimating* for a short time.
    - **Scrubbing:** You can read a value at any time of the chart. On a touch screen, hold your finger on the chart and drag it horizontally. With a mouse, move the pointer over the chart. A vertical line, a dot on the curve and a bubble show the time and the temperature at that point. On the forecast, the bubble starts with *Forecast* and shows the temperature with ≈. The marks disappear when you lift your finger or move the mouse away. The bubble does not cover the target label.
  - For every running cook (a preset food or *Custom*), a collapsed **Settings** section below **Mute alarm**. It has the same controls as the custom start view (modes, temperature bar, steppers, pre-alarm switch and stepper), with the running values as start values. For a preset food, you can for example change from **Target** to **Lower limit only** to let the meat rest up to a temperature. **Apply** calls `update_cook` only with the values that you changed in the section. The comparison uses the values from the moment when you started to edit. If you do not touch the target, the device keeps its exact °F value. The card does not reset a value that changed elsewhere in the meantime. Thus the cook keeps its start, curve and history. If the call is successful, the section closes and the card announces *Applied*. The card keeps the values that you edit while new readings arrive and while **Apply** runs. If you close the section, the card discards an edit that you did not apply.
  - **Mute alarm** while an alarm bit is set.
  - At the end, separate from the other elements, the text button **Finish cook**.
- **Timer** (both views, collapsed under *Timer*, the running time shows next to it): the device timer. It has **Duration** in minutes (−5/−1/+1/+5, only with `number.…_timer_duration`), **Count down**, **Count up** and **Reset**. While a timer runs or rings, only **Reset** shows, and **Mute alarm** on an alarm. The card shows the remaining time (countdown, from `sensor.…_timer_end`) or the elapsed time (count up). The elapsed time counts from the moment when `binary_sensor.…_timer_running` changed to on. Thus, after a reconnect or a Home Assistant restart, it counts from then. On a timer alarm, the card shows *Time's up* and **Mute alarm**. The card writes a changed duration to `number.…_timer_duration` before the timer starts.
- **Disconnected:** a cook that runs keeps its layout. The values show as empty blocks of their size, never the last value, and the buttons are locked.

When only values change, the card changes its elements in place (texts and attributes). Thus the card rebuilds nothing above the viewport. On the iPad (WebKit, no scroll anchoring), a rebuilt card moved the scrolled page. The behaviour was tested in Chromium and WebKit with `tests/browser/card_scroll_check.mjs`. The height of the card stays the same across value updates (reserved note line, fixed status and chart heights). A new state can change the height, for example a status line instead of the times.

New values move into place and do not jump. The digits of the temperature, **Done at**, **Remaining**, **Running for** and the percentage roll for the digits that changed, upward when the value grows and downward when it falls. The progress bar glides. The curve grows to the new reading: the end of the curve, the forecast, the scale, the lines of the target, range, lower limit and pre-alarm with their labels, the gridlines and the zones move together, and the dot on the newest reading breathes once for each new reading. A change of state (for example from the estimate to *done*) blends over, and *done* draws its check mark. The oven stepper folds in and out, and a pressed button gives a short press feedback. **Nothing moves** on the first view, for a new cook, after a value was unknown or unavailable, while the browser page is hidden, after a long break in the display of the chart, or with the system setting *reduce motion*. Nothing runs for good: each movement ends by itself. All colours come from the theme. On a wide card (tablet landscape), the layout has two columns. On phones, the layout has one column. The card text is English or German. The card shows temperatures in °C or °F. Both obey the Home Assistant settings (language and unit system).

### Websocket API

| Command | Result |
|---|---|
| `inkbird_thermometer/presets` | The food list: `categories` (key, `name`, `name_en`, in the order of the card), `foods` (key, `name`, `name_en`, `short`, `short_en`, `category`, `levels` with key/°C/°F in rising order or `target` with `target_fahrenheit` for one target, `default_level`, `pre_alarm` (the default, °C), `carryover`), `doneness` (the four offered levels), `custom`, `legacy_foods` (names of `ribs` and `shellfish`), `carryover` (3 / 7 / 6 °C), `pre_alarm` (the values of the app, °C) and `pre_alarm_max` (140) |
| `inkbird_thermometer/session` (`device_id` or `entity_id`, optional with one device) | `{"entry_id", "session"}`. `session` is `null`, or it has start time, start temperature, mode byte, target, low, food index, doneness index, pre-alarm °C (the last answer of the device), oven temperature °C and `reached_at`. The result also has `custom`: the last custom settings (`mode`, `target`, `low`, `pre_alarm`, `oven_temperature`, °C, `null` before the first custom cook) |

## Supported devices

| Model | Status |
|---|---|
| INT-11I-B | Tested (one unit: station firmware V1.1.4, probe firmware v1.1.4) |
| INT-11I-B-P | **Untested**. According to the Inkbird app (2.1.19), it uses the same protocol |
| ISVT-11-B | **Untested**. According to the Inkbird app (2.1.19), it uses the same protocol |

The integration reads the model from the advertised Bluetooth name. Feedback on the untested models is welcome through [issues](https://github.com/radecke/ha-inkbird-thermometer/issues). If possible, attach the diagnostics.

## Setup

Before you start, install the integration and restart Home Assistant.

1. Make sure that the thermometer is on.
2. Go to **Settings → Devices & services**.
   Home Assistant discovers the thermometer and shows it there.
   If the thermometer does not show, select **Add integration → Inkbird Thermometer**.
3. Click **Add**.
4. Confirm the discovery.

Home Assistant discovers the thermometer by its name (`INT-11I-B…`, `ISVT-11-B…`, or `INKBIRD` together with service `ff00`). Home Assistant also offers devices that advertise only as `INKBIRD` with service `ff00`, because the INT-11I-B advertises like that in pairing mode. Other Inkbird models that advertise in the same way also show. For these models, the login (authentication) probably does not operate correctly. These models are not supported. You can also add the thermometer through **Settings → Devices & services → Add integration → Inkbird Thermometer**. The device keeps the advertised name (for example, `INT-11I-B`), so the entity IDs start with `…int_11i_b_`.

The integration connects each time when the thermometer advertises. It activates notifications on each characteristic, authenticates and stays connected. After a disconnect, it connects again on the next advertisement. There are no artificial waits.

After the authentication, the integration synchronises the device clock. It also reads all settings, the current target, the timer, the device info, the status bits and the short history, as the app does.

**Power-off:** The thermometer does an automatic power-off approximately 12 minutes after the target is cleared, also when Home Assistant is connected. With a target, it stays on. No function in the app or in the protocol changes this.

## Diagnostics

**Settings → Devices & services → Inkbird Thermometer → ⋮ → Download diagnostics** gives these data:

- the connection and authentication state
- all decoded values
- the status bits that are on (also the undecoded bits)
- the device info (station and probe firmware, probe RSSI)
- the read-only alarm mode (`0x11`)
- the short history that the integration reads after it connects (one value per minute)
- the last target acknowledgement
- the cooking session with curve size, peak rate and its temperature, stall state (with the minutes of a running stall confirmation), the rise state of the probe, the curve model (asymptote and τ) and the held estimate
- the number of cook-history records and the last record (without curve)
- the last error codes
- the last payload for each command byte and the last raw payload of each characteristic

The diagnostics redact the Bluetooth addresses of station and probe.

**Debug logging.** Add this to `configuration.yaml`, then restart Home Assistant:

```yaml
logger:
  logs:
    custom_components.inkbird_thermometer: debug
```

The log then has each frame that the integration sends and receives. Use `info` instead of `debug` to see the connection messages without the frame data.

## Troubleshooting

**The thermometer does not show in Home Assistant.**
Make sure that the thermometer is on. The integration needs a Bluetooth adapter or Bluetooth proxy that accepts connections. Then follow the steps in [Setup](#setup). If the thermometer still does not show, add it with **Add integration → Inkbird Thermometer**. Other Inkbird models that advertise in the same way also show, but they are not supported.

**Most entities are `unavailable`.**
The integration connects when the thermometer advertises. Until then, most entities are unavailable. [Device](#device) lists the entities that stay available. The *Connected* sensor is `on` when the integration is connected and authenticated. It is `off` when it is not. Make sure that the thermometer is on and in range of the adapter or proxy. After the connection, the entities show new values. The integration writes one `info` message to the log when it loses the connection. It writes one `info` message when the connection is back. Failed attempts to connect write no `info` messages. Home Assistant shows only warnings and errors by default. To see the `info` messages, set the level of `custom_components.inkbird_thermometer` to `info` or `debug`, as described in [Diagnostics](#diagnostics).

**I want to use the Inkbird app and Home Assistant together.**
It is not tested if the Inkbird app can connect while Home Assistant is connected. See [Limitations](#limitations).

**A command fails.**
The error text names the cause:

| Error text | Meaning |
|---|---|
| The thermometer is not connected. | There is no connection now. Wait for the next advertisement of the thermometer. The integration then connects again. |
| The thermometer did not answer. | The thermometer did not send an answer in time. |
| The thermometer rejected the authentication. | The login failed. The login probably does not operate on models that the integration does not support. See [Setup](#setup). |
| The thermometer reported error *NN*. | The thermometer refused the command. The diagnostics have the last error codes. |
| Failed to send to the thermometer: … | The Bluetooth link could not send the command. |
| The value is out of the device's range. | The target entities accept 0–150 °C, the calibration −7…+7 °C. The permitted target range of the device is unknown. See [Limitations](#limitations). |

The other error texts, for example about the alarm mode or the pre-alarm, name the rule that the value breaks. For the pre-alarm, see [Known issues](#known-issues).

**The card does not show.**
With dashboards in YAML mode, add the card as a `module` resource yourself. The integration writes the URL to the log at `info` level. To see it, set the log level as described in [Diagnostics](#diagnostics). See [Card](#card). After the installation, reload the browser one time.

**Debug logging.**
Set the log level as described in [Diagnostics](#diagnostics).

**Diagnostics.**
Download the diagnostics (see [Diagnostics](#diagnostics)) and attach them to an [issue](https://github.com/radecke/ha-inkbird-thermometer/issues).
| `inkbird_thermometer/recent` (`entry_id`, optional `subscribe: true`) | `{"entry_id", "recent"}`: the [recent starts](#recent-starts), newest first, at most 4. With `subscribe: true`, the result is `null`. Then the same payload follows as an event at once and after each change. `entry_id` is in the result of `inkbird_thermometer/session` |

## Limitations

- The device works in whole °F. The integration rounds temperatures in °C to the nearest °F. Thus the acknowledged value can be slightly different (37 °C → 99 °F → 37.2 °C).
- The permitted target range of the device is unknown. The entities accept 0–150 °C.
- The app decodes lower-limit-only mode (`01`), but it never sends it. The frame layout of this mode is an assumption.
- The integration reads the probe signal one time per connection, not continuously.
- Not implemented: probe pairing, removal of the probe, reset or removal of the device, display brightness (no setting in the app either), change of the alarm repeat mode (`0x11`, read only).
- Not tested: if the Inkbird app can connect while Home Assistant is connected.
- Estimated finish: If there is no new estimate (thermometer off or out of range, a pulled probe, a running stall confirmation), the integration keeps the last estimate for 30 minutes. Then the ETA changes back to `estimating`. With the probe in the station, it shows `estimating` at once.
- A probe that lies on a hot grate or falls out of the meat in the cooker can reach the goal. The cook is then `done` (sticky), and the target alarm of the device also sounds.
- A probe can become warm before you put it into the food (sun, warm counter, hot cooker air). Then it can reach the 6 °C rise early or keep a start temperature that is too high. This delays or distorts the first estimate.
- After a pulled and re-seated probe, the integration keeps the estimate from before for approximately 12–13 minutes. A probe that settles more slowly than in the simulations can still make the first new estimate early. See [Probe pulled or re-seated](#cooking-sessions).
- The stall thresholds and the Newton model use textbook values. These values are not yet tested against real cooks with this device.
- Tested with **one** INT-11I-B (station firmware V1.1.4, probe firmware v1.1.4, from a BLE capture of that unit). The INT-11I-B-P and ISVT-11-B are untested.
- Several thermometers in one Home Assistant installation are untested. For that case, the services and the card take a `device_id`.
- The card uses the language of Home Assistant (English or German, other languages show English) and its unit system (°C or °F).

### Known issues

- A held estimate shows only while its finish is still in the future. When that time passes without a new estimate, the state changes back to `estimating`.
- When the fire stops on a large cut, the integration can detect a short false stall. After that, the card shows *Estimating* while the meat cools.
- After a change of the goal, a pull of the probe can show an estimate for the old goal again for a short time.
- The integration can keep a write that was not successful in memory across a reconnect. Then it does not identify a later identical change in the Inkbird app as a new cook.
- The count-up timer starts to count again after a Home Assistant restart or a reconnect.
- On very narrow phones, the stepper row can overflow slightly.
- On German phones, the card label for *Estimating* wraps.
- To mute a timer that rings without a running cook, you must open the *Timer* section first.
- Screen readers can announce the finish time every minute when it changes.
- **Pre-alarm only with a target alone:** The integration behaves like the Inkbird app. The custom-preset screen of the app sets the pre-alarm to off when you activate the lower limit. It also does not accept the pre-alarm while a lower limit is set (app 2.1.19, `INT11iCustomPresetActivity`, listeners of `switchLowTemp` / `switchPreAlarm`, with `INT11iPreAlarmEnableTipsDialog`). Thus `start_cook` and `update_cook` do not accept a pre-alarm with a range or a lower limit only (explicit or inferred). Each write in those modes sends the pre-alarm as off (also from the alarm mode select and the target / lower limit numbers). The card hides the pre-alarm for both modes in the start form and in *Settings*. The app never sends that combination, so it is unknown which limit the device would warn against in range mode. The `number.…_pre_alarm` entity does not accept a value other than `0` while the running mode is a range or lower limit only.
- `update_cook` while an alarm rings: It is not tested on the device if the device stops a target alarm or pre-alarm that rings when the target moves away. **Mute alarm** stays available.
- The `forecast` attribute starts at the newest per-minute curve point. Thus it changes one time per minute, not with each reading. The card anchors it again on the newest reading. The card scales the values between that reading and (finish, goal) and keeps the straight line or the Newton curve. Thus the dashed line starts exactly at the measured end. When the reading is below the forecast, the line in the card is a little steeper than the line of the attribute.
- A held estimate (no new estimate for a maximum of 30 minutes) keeps its finish. Thus its forecast goes from the newest curve point to that finish (the card anchors it again on the newest reading). It does not go along the curve that made the estimate.

## Protocol

The protocol comes from reverse engineering of the official app (Android 2.1.19, decompiled, and an iOS BLE capture). The authentication and the high target were tested against the device on 2026-11-22. Service `ff00`:

- `ff01` (notify): bytes 0–1 probe temperature, u16 little endian, °F × 100. Byte 2 unknown.
- `ff03` (read, notify): status bits, least significant bit first per byte (0 probe connected, 1 probe charging, 3 too cold, 4 target reached / too hot, 7 and 15 over-temperature, 9 pre-alarm, 12 paired, 14 probe battery, 16 station charging, 24 authenticated, 27 timer alarm, 31 timer running).
- `ff04` (read): short history. Byte 0 is the number of data bytes, bytes 2–5 are the start (unix seconds), then i16 °F × 100 per minute. `7ffe`/`7fff`/`8000` = no value.
- `2a19` (battery): byte 0 station %, byte 1 probe %.
- `ff02` (notify, write without response): frames `[len][cmd][payload]`, several per write or notification. The device answers here only after notifications are active on **all** notify characteristics. The integration joins answers that come in several notifications.
- Authentication for each connection: `01 fb` → device `07 fb` + 6 byte challenge → `08 fc` + 2 byte ms + 4 byte unix seconds (little endian) + a check byte = CRC-8/DVB-S2 over the 6 time bytes followed by CRC-8/DVB-S2(time bytes) and CRC-8/CDMA2000(challenge) → device `02 fc 00` (ok) or `02 fc 01`. The device answers unauthenticated commands with `02 fe 03`.
- Init: `07 19` + clock, then the queries `01 04`, `02 02 01`, `01 08`, `02 0a ff`, `01 0c`, `01 11`, `01 15`, `01 24`, `02 26 01`, `02 37 01`. The device answers each query with a frame of the same command byte.

How the integration confirms each command:

| Command | Frame | Confirmation |
|---|---|---|
| Target / range / low | `09 01 01 <mode> <high> <low> <doneness> <food+1>` + `04 23 01 00 00` (high, no pre-alarm) or `06 23 01 <pre °F> 00 00 00` | device answers `09 02` (echo) and `06 24` (pre-alarm) |
| Clear target | `09 01 01 00 …` + `04 23 01 00 00` | `09 02` |
| Pre-alarm alone (no target) | `06 23 01 <pre °F> 00 00 00` | `06 24` |
| Unit | `02 03 43`/`46` | no known echo → re-query `01 04` |
| Sound | `03 0b 5a 02` / `03 0b 11 01` | re-query `01 0c` |
| Display-off time | `03 07 <u16 LE s>` | re-query `01 08` |
| Calibration | `0e 09 01 <i16 LE n × 180> 00 × 10` | re-query `02 0a ff` |
| Name | `[len] 36 01 <UTF-8>` | re-query `02 37 01` |
| Timer start | `0a 25 <01 down / 81 up> <start u32> <end u32>` | re-query `02 26 01` |
| Timer reset | `03 27 01 00` | re-query `02 26 01` |
| Alarm acknowledge | `02 0d 0f`, `03 29 0f 00`, `02 35 0f`, `03 27 01 00` | none. The status bits (`ff03`) show the result |
| Clock | `07 19 <s u32><ms u16>` | The capture shows `05 20 <s>`. The integration does not wait for it |

A state changes only when the device answers, never optimistically. Details and test vectors: `custom_components/inkbird_thermometer/protocol.py` and `tests/test_protocol.py`.

## Tests

`python3 tests/test_protocol.py` runs the protocol tests without Home Assistant. The full suite must have the Home Assistant test helpers: `pytest-homeassistant-custom-component` up to Home Assistant 2026.10, and `pytest-homeassistant` (same version as Home Assistant) from 2026.11. Then run `pytest` from the repository root. Before each release, the suite runs locally against the minimum version from `hacs.json` and against the current release. CI runs only hassfest and the HACS action. `ruff check .` and `ruff format --check .` use `ruff.toml`. The card tests (`tests/card_cook_test.mjs`, run by `tests/test_card.py`) must have Node.js. Without Node.js, the card tests are skipped. The browser checks `tests/browser/card_picker_check.mjs`, `tests/browser/card_scroll_check.mjs` and `tests/browser/card_motion_check.mjs` drive the card with Playwright (the scroll check in Chromium and WebKit). Pass the path of the Playwright module as the argument.

## License

MIT
