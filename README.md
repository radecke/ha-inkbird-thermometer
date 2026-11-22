<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/radecke/ha-inkbird-thermometer/main/custom_components/inkbird_thermometer/brand/dark_logo@2x.png">
    <img alt="Inkbird Thermometer" src="https://raw.githubusercontent.com/radecke/ha-inkbird-thermometer/main/custom_components/inkbird_thermometer/brand/logo@2x.png" width="412">
  </picture>
</p>

# Inkbird Thermometer for Home Assistant

A Home Assistant custom integration for the **Inkbird INT-11I-B** Bluetooth meat thermometer (and, untested, the INT-11I-B-P and ISVT-11-B, see [Supported devices](#supported-devices)).
It connects through Home Assistant's Bluetooth stack, so it works with a local adapter or an ESPHome Bluetooth proxy. What it does:

- **Device functions of the Inkbird app:** live probe temperature and batteries, target / range / lower-limit alarms with pre-alarm, food and doneness presets, the timer, acknowledging alarms, the device settings (unit, sound, display-off time, calibration, name) and the alarm status bits, plus an event entity for notifications.
- **Cooking session:** what is cooked since when, start temperature, progress, and a per-minute temperature curve; survives disconnects and restarts.
- **Estimated finish (ETA):** states `estimating` / `estimate` / `stall` / `done`; no estimate before the probe has risen 6 °C; then a straight-line estimate from the last 5 minutes, and the last estimate is held for up to 30 minutes whenever no new one can be made (so after the rise the card shows a time, the stall or done).
- **Oven temperature and Newton model:** with an optional oven (chamber) temperature the estimate follows Newton's law of heating once the rise slows down.
- **Stall detection** for large cuts (brisket, pork shoulder, …), confirmed after 20 minutes of plateau, with a `stall` event once per cook.
- **Cook history:** finished cooks with their curves are stored as the basis for learning cook times later.
- **Services** `start_cook` / `finish_cook` to start a cook with food, doneness, target, range or lower limit, pre-alarm and oven temperature from automations.
- **Lovelace card** `custom:inkbird-cook-card` with the app's food presets, the running cook, its estimate and curve, the device timer and a visual editor; English or German, °C or °F; registered automatically (storage-mode dashboards).
- **Diagnostics** with the decoded state, the session and the last raw frames.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/radecke/ha-inkbird-thermometer/main/docs/card-running-dark.png">
  <img alt="Simulated: cook card during a cook: Roasts, medium rare, target 54 °C, 41 °C core, ready at 6:55 PM, 35 min remaining (oven-based), temperature curve" src="https://raw.githubusercontent.com/radecke/ha-inkbird-thermometer/main/docs/card-running-light.png" width="480">
</picture>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/radecke/ha-inkbird-thermometer/main/docs/card-start-dark.png">
  <img alt="Simulated: cook card start form: food tiles, Roasts selected, doneness medium rare 54 °C, probe at 5 °C, optional oven temperature, Start" src="https://raw.githubusercontent.com/radecke/ha-inkbird-thermometer/main/docs/card-start-light.png" width="480">
</picture>

*Simulated cook (not measured): Roasts, medium rare (54 °C), oven 160 °C, probe started at 5 °C. Rendered from the card in this repository with Home Assistant's default theme.*

## Installation

Before you start:

- Home Assistant **2026.5.0** or newer.
- [HACS](https://hacs.xyz) installed (for the HACS way).
- A working [Bluetooth](https://www.home-assistant.io/integrations/bluetooth/) setup: a local adapter or an ESPHome Bluetooth proxy that supports **active connections**.
- **Close the Inkbird phone app** (or turn off Bluetooth on the phone): the thermometer accepts only one Bluetooth connection at a time.

### HACS (custom repository)

Once Inkbird Thermometer is in the HACS default list, skip steps 2–3: search for **Inkbird Thermometer** in HACS, open it and continue with step 5.

1. Open **HACS** in Home Assistant.
2. Open the menu **⋮** (top right) → **Custom repositories**.
3. Enter the URL `https://github.com/radecke/ha-inkbird-thermometer`, choose the type **Integration** and click **Add**.
4. Search for **Inkbird Thermometer** in HACS and open it.
5. Click **Download** and confirm.
6. Restart Home Assistant.
7. Go to **Settings → Devices & services**: the switched-on thermometer is discovered and shown there; click **Add** and confirm. If it does not appear, use **Add integration → Inkbird Thermometer**.

### Manual

1. Copy `custom_components/inkbird_thermometer` from this repository into your `config/custom_components/` folder.
2. Restart Home Assistant and continue with step 7 above.

### Uninstalling

1. **Settings → Devices & services → Inkbird Thermometer → ⋮ → Delete** (for each thermometer). This also deletes the stored session and cook history; with the last thermometer the card's Lovelace resource is removed automatically (remove cards using it from your dashboards).
2. In **HACS**, open *Inkbird Thermometer* → **⋮ → Remove** (manual install: delete `config/custom_components/inkbird_thermometer`).
3. Restart Home Assistant.

## Test status

| Status | What |
|---|---|
| **Verified on the device** (one INT-11I-B, station/probe firmware V1.1.4 / v1.1.4, Home Assistant 2026.11.2; card on an iPad) | With pre-releases 0.1.1–0.3.0: probe temperature; setting and clearing a target with the alarm; pre-alarm; calibration; display unit; sound; countdown timer; the alarm event; display-off time (takes effect after about 30 s); the alarm status bits. With 0.4.0 (pre-release): connection after power-on in about 7 s (one measurement); card: start with a preset, start with an oven temperature, changing the oven temperature, *Estimating* before the rise, the finish time after the rise, *done · time*, muting the alarm from the card, finishing a cook; the cook history record; automatic registration of the card resource |
| **Unit-tested only** | Stall detection and confirmation; the Newton (oven-based) estimate; the held estimate; probe pull handling; restoring the session after a restart; cooks of 10 minutes or longer (`complete`); the card in English and in °F; the card editor; the timer in the card; lower-limit-only start; remembered doneness; chart marks; press-and-hold steppers; *Custom* (own target) mode |
| **Untested** | INT-11I-B-P and ISVT-11-B; several thermometers in one installation; dashboards in YAML mode |

Anything not listed as verified has not been checked on a real device. On Home Assistant 2026.5 (minimum) only the automated tests were run. See [Known issues](#known-issues).

> Not affiliated with or endorsed by INKBIRD.

## Features

Entity IDs below assume the device name `INT-11I-B`.

### Cooking

| Entity | Description |
|---|---|
| `sensor.…_temperature` | Probe temperature in °C, pushed by the device every few seconds |
| `number.…_target_temperature` | Target (upper) temperature, °C, step 1. Keeps a running range and the pre-alarm/food/doneness of the running cook |
| `number.…_lower_limit` | Lower limit, °C. With a running target it becomes a range, without one a lower-limit-only alarm |
| `select.…_alarm_mode` | `off` / `target` / `range` / `low` (mode byte 00 / 10 / 11 / 01). Switching back on reuses the last temperatures |
| `select.…_pre_alarm` | `off`, 5, 10, 20, 30 °C before the target (sent as 0/9/18/36/54 °F) |
| `button.…_clear_target` | Removes the target (same as `finish_cook`) |
| `binary_sensor.…_target_reached`, `…_too_cold`, `…_over_temperature`, `…_pre_alarm_active` | Alarm status bits of the device (`ff03`) |
| `event.…_alarm` | Fires `target_reached`, `too_cold`, `pre_alarm`, `over_temperature`, `timer_done`, `probe_battery_low` when the matching status bit turns on. Bits already set when the connection starts do not fire. Also fires `stall` (from the integration, not the device) at most once per cook, when it first enters the stall, see [Stall](#stall) |
| `button.…_mute_alarm` | Acknowledges the active alarms on the device (temperature, pre-alarm, probe battery, timer); with no known alarm it sends the temperature acknowledge |

### Cooking session

| Entity | Description |
|---|---|
| `sensor.…_cook_progress` | Percent from the start temperature to the target, 0–100 (see below). Unknown without a session |
| `sensor.…_estimated_finish` | Timestamp when the target will be reached (see below). Only has a value while `…_cook_eta` is `estimate` |
| `sensor.…_cook_eta` | ETA state (enum): `estimating`, `estimate`, `stall`, `done`; attribute `method` (`line` / `newton`) in state `estimate`; attribute `reached_at` (ISO time the goal was first reached) once it was reached. Unknown without a session or in lower-limit-only mode |
| `number.…_oven_temperature` | Oven (chamber) temperature of the running cook. Range 0–300 °C (32–572 °F): **set the minimum value (0 °C / 32 °F) to clear it**; values between the minimum and 30 °C (86 °F) are refused with an error (no oven); 30–300 °C sets it. Kept in the session, never sent to the thermometer. Available only while a session runs |
| `sensor.…_cook_start` | Timestamp the session started |
| `sensor.…_food` | Food of the session (enum: `veal_steak` … `venison`, `custom`; shown with the app's names) |
| `sensor.…_doneness` | Doneness (enum: `blue_rare`, `rare`, `medium_rare`, `medium`, `medium_well`, `well_done`); unknown for foods without a doneness choice and for custom targets |

Separate enum sensors instead of attributes on the progress sensor: each value gets its own history, translated states and can be used in automations and conditions directly.
*Cook start*, *Food*, *Doneness*, *Oven temperature* and *Cook ETA* stay available while the thermometer is off (the ETA comes from the session: `done` stays `done`, a `stall` stays; without fresh readings the last estimate is held for up to 30 minutes, then it shows `estimating`); *Cook progress* and *Estimated finish* need the connection (they need the temperature).

**Units:** temperature entities are shown in Home Assistant's unit system — with °F you see °F, and the number entities take °F. The services (`start_cook`) always take °C.

### Timer

| Entity | Description |
|---|---|
| `number.…_timer_duration` | Minutes (1–1439) for the start buttons; kept in Home Assistant, always available |
| `button.…_start_countdown`, `button.…_start_count_up` | Start a timer on the device with that duration |
| `button.…_reset_timer` | Stops/resets the timer |
| `sensor.…_timer_end` | Timestamp when a running countdown ends |
| `binary_sensor.…_timer_running`, `…_timer_alarm` | Timer status bits |

### Device

| Entity | Description |
|---|---|
| `sensor.…_probe_battery`, `sensor.…_station_battery` | Percent (diagnostic) |
| `binary_sensor.…_probe_connected`, `…_probe_charging`, `…_station_charging`, `…_probe_battery_alarm` | Status bits |
| `select.…_display_unit` | °C / °F on the station's display (config) |
| `switch.…_sound` | Buzzer on/off (config) |
| `select.…_display_off_after` | 5, 10, 30, 60, 90 or 120 s (config; the list of the Android app) |
| `number.…_calibration` | Probe offset −7…+7 °C, step 1 (config) |
| `text.…_device_name` | Name stored on the device, max. 28 bytes UTF-8 (config) |
| `sensor.…_probe_signal` | RSSI of the probe in dBm, read once per connection (diagnostic, disabled by default) |
| `binary_sensor.…_connected` | On while connected **and** authenticated; always available |

The station firmware is shown as the device's software version; the probe firmware is in the diagnostics.
All entities except *Connected* and *Timer duration* are unavailable while the thermometer is not connected; after a reconnect they show fresh values only.

## Services

### `inkbird_thermometer.start_cook`

Target: the thermometer (device or one of its entities).

| Field | Description |
|---|---|
| `target` | Target (upper) temperature, °C. Required for `target` and `range` |
| `low` | Lower limit, °C. Required for `range` and `low` |
| `mode` | `target`, `range` or `low`. Default: `range` with `target` and `low`, `low` with only `low`, otherwise `target` |
| `pre_alarm` | `off` (default), `5`, `10`, `20`, `30` (°C before the target) |
| `food_index` | Food of the Inkbird app, 0–30 (0 veal steaks, 1 beef, 2 chicken, … 25 venison chops, 26 custom, … 30 beef ribs). Default 26 |
| `doneness` | Doneness of the Inkbird app, 0–5 (blue rare, rare, medium rare, medium, medium well, well done → bytes 00/01/03/05/07/0a). Default: the food's default (5, well done); 0 for custom |
| `oven_temperature` | Optional oven (chamber) temperature, °C, 30–300. Stored in the new session (not sent to the device); enables the Newton estimate. Can be changed later with `number.…_oven_temperature` |

**Presets (foods 0–25):** without `target` the app's temperature for the food and doneness is used. A `target` equal to the preset's °C value (as the card sends it) is replaced by the preset's exact °F value, so the device gets what the app sends (195 °F shows as 91 °C, and 91 °C would go back as 196 °F). A doneness the food does not have is an error when no `target` is given. Other targets are sent as given.

```yaml
action: inkbird_thermometer.start_cook
target:
  device_id: <your thermometer>
data:
  target: 57
  low: 50
  pre_alarm: "5"
```

```yaml
# Steak, medium rare: 130 °F / 54 °C from the app's table
action: inkbird_thermometer.start_cook
target:
  device_id: <your thermometer>
data:
  food_index: 8
  doneness: 2
```

### `inkbird_thermometer.finish_cook`

Removes the target and alarm (same as the *Clear target* button) and ends the session.

## Cooking sessions

- **Start:** when the device acknowledges a target while no session runs (service `start_cook`, the target/lower-limit numbers, the alarm-mode select, or a target found on the device after connecting). `start_cook` always starts a new session, even while one runs — started by the device's answer to that command only (not by the target read while connecting); if `start_cook` fails, no new session starts; if the device's answer arrives late, the running session only takes its values (target, food, doneness). Changing the target with the number entity keeps the running session and its start.
- **Re-started in the Inkbird app:** if a cook is `done` and the goal changes to at least 10 °C above the current temperature, the old session ends (history) and a new one starts. A food change alone, or the same goal again, only updates the session. Changes made from Home Assistant (target, lower limit, alarm mode, pre-alarm, `start_cook`, clear) are never taken for an app restart: raising the goal of a done cook from Home Assistant keeps the cook (it is just no longer `done`).
- **Stored:** start time, start temperature, mode, target, lower limit, food, doneness, pre-alarm, oven temperature, the time the goal was first reached (`reached_at`), plus the per-minute curve, the stall state (and how many minutes a stall is being confirmed), whether the Newton model was chosen, the last valid estimate (held ETA) and the last reading. Kept in `.storage/inkbird_thermometer.session.<entry_id>`, so it survives disconnects and restarts. Session start, end, target and oven changes and reaching the goal are written at once; new curve points, start-temperature changes and the held estimate at most once a minute, and everything (including the minute in progress) at once when the integration is unloaded (so a reload or removal never brings back an old state).
- **Start temperature:** the probe reading when the session starts (the first reading if none was known yet). As long as the probe has not risen 6 °C, any lower reading lowers it to the lowest reading seen — for a cook started before the probe was in the cold food. "Risen" means a **per-minute curve point** (minute mean, see Curve) 6 °C above the start temperature or above the lowest curve point so far, whichever is higher — the same rule live and after a restart (both use the curve); so the rise is seen at the latest when the minute it happens in is complete. Once risen it stays risen for the cook. These changes are written with the curve (at most once a minute).
- **Probe in the station:** readings are ignored for the session, the ETA and the curve while the probe sits in the station (charging status bit) or the device sends no value.
- **End:** when the device acknowledges *no* target: `finish_cook`, *Clear target*, alarm mode `off`, or no target reported after a reconnect (e.g. cleared on the station).

**Progress:** `(T − T_start) / (T_goal − T_start)`, clamped to 0–100 %. In target mode `T_goal` is the target. In range mode it is the **lower bound**: the food is ready once it is inside the range, so 100 % means "in range" (the card shows that explicitly). Lower-limit-only mode has no progress. A session that started at or above its goal shows 0 % until the goal is reached, then 100 %.

**Curve:** the readings of each minute of the session are averaged into one point (offset of the minute's beginning from the session start in seconds, mean °C rounded to 0.1); a minute becomes a point with the first reading of a later minute, and the minute in progress is added when the session ends. Minutes without readings (thermometer off, probe in the station) have no point. At most 1440 points (24 h); beyond that the oldest are dropped. Cleared when a new session starts, together with the in-memory readings of the ETA (the last 30 minutes; kept over a disconnect, lost on a restart).

**ETA state** (`sensor.…_cook_eta`), checked in this order:

| State | When |
|---|---|
| `done` | the goal was reached: set by the first reading at or above it and **kept** even if the temperature falls again (resting). Raising the goal above the current temperature clears it |
| `stall` | the cook is in a confirmed stall (no time is shown), also right after a restart |
| `estimate` | a new finish time could be computed (`…_estimated_finish`, attribute `method` = `line` or `newton`) — or, after the rise, the **last valid estimate is held** (same finish time and method) because no new one can be computed right now; held for at most **30 minutes** after the reading it was computed from |
| `estimating` | before the probe has risen **6 °C**; the probe sits in the station; or no new estimate for more than 30 minutes |

No new estimate (so the held one shows, if any) when: there are no or too few readings (less than 2 minutes or fewer than 3 readings in the 5-minute window, e.g. after a restart), the newest reading is older than **5 minutes** (thermometer off or out of range), the readings are disturbed by a drop (probe pulled or re-seated, see below), a stall is being confirmed, the rate is 0 or negative, or the result is not finite or more than **24 hours** away. The held estimate is stored with the session, so after a restart it shows at once (if it is younger than 30 minutes). It is dropped when the goal or the oven temperature changes.

The 6 °C rule: in the first minutes the probe settles into the food and the rate says little about the rest of the cook.

**Straight line (`line`):** an ordinary least-squares line through all temperature readings of the **last 5 minutes** (the device pushes a reading every few seconds) gives the rise rate `r`. The estimate is `t_last + (T_goal − T_last) / r`, counted from the newest reading (not from the fitted line, which would lag by half the window), rounded to the full minute. There is no minimum rate: a slow rise gives a late finish time; beyond 24 hours there is no new estimate. No smoothing beyond the regression itself: a change of the heat shows up fully after 5 minutes and half-way after about 2.5 minutes. Readings are kept in memory only; a disconnect keeps them, after a restart the estimate needs 2 minutes of new data (meanwhile the held estimate shows).

**Probe pulled or re-seated:** a reading more than **2.5 °C** below the highest reading before it starts a drop; its end is its lowest reading (before the probe rises again by more than 2.5 °C). The rate ignores all readings up to **7 minutes** after that end (rebound settling) and then needs a **full 5-minute window** of readings; until then (about 12–13 minutes after a short pull) the last estimate from before the drop is held. An estimate made from the very first falling reading, before it was recognised as a drop, is discarded the same way (it can show for one reading). In simulations of a 30-second pull (drop of 10–25 °C, re-seated probe settling with a 40–60-second time constant, with and without oven temperature) the first new estimate differed from the one before the pull by 2–17 minutes.

**Oven temperature, Newton (`newton`):** a piece of meat in an oven heats along Newton's law, `dT/dt = (T_oven − T) / τ`: fast at first, slower and slower towards the oven temperature — a straight line through the current rate is then too optimistic. When an oven temperature is set (service field or number), it is **above the goal**, and the cook is **past the inflection point**, the estimate uses `τ = (T_oven − T) / r` and `remaining = τ · ln((T_oven − T) / (T_oven − T_goal))` (`r` as for the straight line). Past the inflection point means: the 5-minute rate of the per-minute curve is below 0.9 × the peak rate (see [Stall](#stall)) on **3 consecutive curve minutes**, counting only windows after the 6 °C rise and not touching a pulled and re-seated probe (drop of more than 2.5 °C between curve points and the 10 minutes after it). Before that, or without an oven temperature above the goal, the straight line is used. Once Newton has been chosen it stays for the rest of the session as long as the oven temperature stays set and above the goal (a short faster rise does not flip it back); clearing the oven temperature goes back to the straight line. A result more than 24 hours away, or non-finite or non-positive intermediate values, give no new estimate.

### Stall

Large cuts cooked low and slow (brisket, pork shoulder) plateau for hours between about 60 and 80 °C while moisture evaporates from the surface. During that plateau a rate-based ETA is meaningless, so the integration detects it and shows `stall` instead of a time.

Rates come from the per-minute curve: the least-squares slope over the last **10 minutes** (at least 9 minutes covered). The **peak rate** is the highest such 10-minute slope of the cook, counting only windows that start at or after the first curve point 6 °C above the start temperature (so probe settling and insertion do not count), and skipping windows with a drop of more than 2.5 °C plus the 10 minutes after it (probe pulled and re-seated, rebound); the mean temperature of that window is kept with it (`T_peak`).

- **Enters** when all of these hold on **20 consecutive curve minutes** (confirmation; during it the last estimate is held, no `stall` is shown and no event fires):
  - the food is one of `beef_brisket`, `pork_shoulder`, `bbq_ribs`, `roast`, `ribs`, `fresh_ham`, `turkey`, `custom`;
  - 60 °C ≤ T ≤ 80 °C (latest minute) and the goal at least **10 °C** above T (keeps sous-vide and cooks close to their goal out);
  - peak rate ≥ 0.1 °C/min;
  - plateau: current 10-minute rate below **1/3** of the peak, below **0.05 °C/min** and at least **−0.01 °C/min**, and T within **1 °C** of the highest curve point since the last drop of more than 2.5 °C (probe re-seated: measured against its new level) or since the 6 °C rise, whichever is later (a cooling probe — resting — is no stall);
  - with an oven temperature: current rate below **1/2** of the rate Newton's law expects at T, `peak × (T_oven − T) / (T_oven − T_peak)` (normal heating that slows down towards the oven temperature is no stall);
  - no drop of more than 2.5 °C between two curve points in the 10-minute window (probe pulled or re-seated).
- **Leaves** (hysteresis) when the current rate is **0.1 °C/min** or more, or — with an oven temperature — at least **0.7** of the Newton rate above (it entered below 0.5); when T is above 80 °C (or below 60 °C) or more than **1.5 °C** below the highest curve point (same maximum as above); when the food is no longer a large one; or when the session ends. While the 10-minute window touches a drop of more than 2.5 °C or the 10 minutes after it (probe pulled and re-seated), the stall holds.
- The stall is stricter than "slower than at the peak": it needs an absolute plateau (below 0.05 °C/min). A stall that still creeps up at 3–6 °C per hour shows as a (long) estimate, not as `stall`. It can only be detected while readings arrive.
- `event.…_alarm` fires `stall` **at most once per cook**, when the first stall is confirmed; a later plateau in the same cook shows the `stall` state again but fires no event, leaving fires nothing. A plateau shorter than the confirmation is not counted (no event, `stall_seen` in the history stays `false`). The state and the confirmation count are checked once per completed minute and stored with the session, so a restart does not fire it again.

**Stall notification** (example; adjust the entity IDs and the notify action; `state_translated` gives the food's name, e.g. *Beef brisket*, instead of its key `beef_brisket`):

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

When a session ends (finished, cleared, or replaced by a new `start_cook`), a record is appended to `.storage/inkbird_thermometer.<entry_id>.cooks`: `started`, `ended` (ISO, the time of the **last reading**, not of finishing), `duration_s` (`ended − started`), `time_to_goal_s` (`reached_at − started`, or `null`), `food` and `doneness` (preset keys or `null`), `mode`, `target`, `low`, `oven_temperature`, `start_temperature`, `reached_goal` (goal reached, or curve / last reading at the goal), `complete`, `stall_seen`, and the `curve` (`[[offset_s, °C], …]`). Cooks with fewer than 5 curve points (accidental starts) and a second record with the same `started` are not stored; at most 200 records are kept, the oldest dropped. Only records with `complete: true` (goal reached and at least 10 minutes long) are meant to count as real cooks for learning. The history is the basis for learning cook times per food later; **nothing learns from it yet** (the planned minimum of 5 complete cooks per food is a placeholder). Diagnostics show the number of records and the last one without its curve. Removing the integration deletes it.

## Card

The integration ships the cook card `custom:inkbird-cook-card`.

**Resource:** with dashboards in storage mode (the default) the card is registered as a Lovelace resource automatically (`/inkbird_thermometer/inkbird-cook-card.js?v=<version>`, updated with each version, added again when a thermometer is set up if it was deleted, removed when the last thermometer is removed — ignored discoveries do not count). With dashboards in YAML mode add that URL as a `module` resource yourself.

**Add the card:**

1. Open the dashboard, click **⋮ → Edit dashboard** (pencil).
2. Click **Add card** and search for **Inkbird** — the card appears as *Inkbird Thermometer – Cook card*. (If it does not show up, reload the browser once after installing.)
3. The card has a visual editor: pick the thermometer (device picker, limited to Inkbird thermometers) or leave it empty to use the only one. Or choose **Manual** and enter the YAML:

```yaml
type: custom:inkbird-cook-card
entity: sensor.int_11i_b_temperature   # or: device_id: <device id>
```

| Option | Description |
|---|---|
| `device_id` | Optional. The thermometer device (what the visual editor sets). |
| `entity` | Optional. Its temperature sensor, the older way to pick the device; `device_id` wins when both are set. |

Without `entity`/`device_id` the card uses the only configured thermometer. It finds the other entities of the device through the entity registry, so renamed entity IDs keep working.

- **Header:** current temperature, connection, probe and station battery.
- **No session:** the app's 26 foods plus *Custom* as tiles; for a food its doneness levels with the temperature, preselected with the doneness last used for that food in this browser — stored when a cook is started with it, not when a chip is only tapped (browser local storage; the app's default without it); **Start** calls `start_cook` with food, doneness and the preset temperature. *Custom*: mode **Target**, **Range** (lower limit and **Upper limit**) or **Lower limit only** (`mode: low`, no target, no pre-alarm); temperatures with −5/−1/+1/+5 buttons (a tap steps once, press and hold to repeat; a scroll that starts on a button changes nothing); pre-alarm off/5/10/20/30 °C. **Oven (optional)** for both (sent as `oven_temperature`).
- **Running:** food, doneness, target (or range), progress bar from the start temperature to the goal, **Ready at** (estimated finish) and **Remaining** (long remaining times as h:mm; *Estimating* while `estimating`, with *(after +6 °C rise)* below it, +11 °F in °F; **Stall** with the hint *Core temperature plateau, takes longer* during the stall; *(oven-based)* below the time when the Newton model is used), an oven-temperature input (`number.…_oven_temperature`), the temperature curve since the start (history plus live values, drawn as SVG; the target as a labelled dashed line, a range as a band in the theme's success colour with dashed edges, a lower limit as a labelled dashed line; labels at the left edge, away from the newest point), **Mute alarm** while an alarm bit is set, and at the very end, set apart, the text button **Finish cook**.
- **Timer** (both views, collapsed under *Timer*; the running time shows next to it): the device timer — **Duration** in minutes (−5/−1/+1/+5, only with `number.…_timer_duration`), **Count down**, **Count up**, **Reset** (while a timer runs or rings only **Reset**, and **Mute alarm** on an alarm), the remaining (countdown, from `sensor.…_timer_end`) or elapsed time (count up, counted from when `binary_sensor.…_timer_running` turned on, so after a reconnect or a Home Assistant restart it counts from then), *Time's up* and **Mute alarm** on a timer alarm. A changed duration is written to `number.…_timer_duration` before the timer starts.
- **Disconnected:** one compact line; the session's food if one runs.

All colours come from the theme; the layout switches to two columns from 720 px card width (tablet landscape) and stacks on phones. The card text is English or German (*Eigene*, *Garen beenden*, *Plateau*, …) and temperatures are shown in °C or °F, both following the Home Assistant settings (language and unit system).

### Websocket API

| Command | Result |
|---|---|
| `inkbird_thermometer/presets` | The preset table: `foods` (index, key, German `name`, `name_en`, `doneness` list with index/°F/°C, `default_doneness`), `doneness` labels, `custom_index`, `pre_alarm` options |
| `inkbird_thermometer/session` (`device_id` or `entity_id`; optional with one device) | `{"entry_id", "session"}`; `session` is `null` or start time, start temperature, mode byte, target, low, food index, doneness index, pre-alarm °C, oven temperature °C, `reached_at` |

## Supported devices

| Model | Status |
|---|---|
| INT-11I-B | Tested (one unit: station firmware V1.1.4, probe firmware v1.1.4) |
| INT-11I-B-P | **Untested** — uses the same protocol according to the Inkbird app (2.1.19) |
| ISVT-11-B | **Untested** — uses the same protocol according to the Inkbird app (2.1.19) |

The model is taken from the advertised Bluetooth name. Feedback on the untested models is welcome via [issues](https://github.com/radecke/ha-inkbird-thermometer/issues), ideally with the diagnostics attached.

## Setup

Turn the thermometer on. Home Assistant discovers it by its name (`INT-11I-B…`, `ISVT-11-B…`, or `INKBIRD` together with service `ff00`); confirm the discovery. Devices that advertise only as `INKBIRD` with service `ff00` are offered too, because the INT-11I-B advertises like that in pairing mode; other Inkbird models that advertise the same way are offered as well but are expected to fail at login (authentication); they are not supported. You can also add it via **Settings → Devices & services → Add integration → Inkbird Thermometer**. The device keeps the advertised name (e.g. `INT-11I-B`), so the entity IDs start with `…int_11i_b_`.

The integration connects whenever the thermometer advertises, enables notifications on every characteristic, authenticates and stays connected. After a disconnect it reconnects on the next advertisement. There are no artificial waits.

After authenticating, it synchronises the device clock and reads all settings, the current target, the timer, the device info, the status bits and the short history, like the app does.

**Power-off:** the thermometer switches itself off about 12 minutes after the target has been cleared, even while Home Assistant is connected. With a target set it stays on. Nothing in the app or the protocol changes this.

## Diagnostics

**Settings → Devices & services → Inkbird Thermometer → ⋮ → Download diagnostics** gives the connection and authentication state, all decoded values, the set status bits (including undecoded ones), the device info (station and probe firmware, probe RSSI), the read-only alarm mode (`0x11`), the short history read after connecting (one value per minute), the last target acknowledgement, the cooking session with curve size, peak rate and its temperature, stall state (with the minutes of a stall being confirmed), whether the probe has risen, Newton latch and the held estimate, the cook-history count and its last record (without curve), the last error codes, the last payload per command byte and the last raw payload of every characteristic. The Bluetooth addresses of station and probe are redacted.

Debug logging (`custom_components.inkbird_thermometer: debug`) logs every frame sent and received.

## Limitations

- The device works in whole °F. Temperatures in °C are rounded to the nearest °F, so the acknowledged value can differ slightly (37 °C → 99 °F → 37.2 °C).
- The allowed target range of the device is unknown; the entities accept 0–150 °C.
- Lower-limit-only mode (`01`) is decoded by the app but never sent by it; its frame layout is an assumption.
- The probe signal is read once per connection, not continuously.
- Not implemented: pairing or removing the probe, resetting/removing the device, display brightness (no setting in the app either), changing the alarm repeat mode (`0x11`, read only).
- Not tested: whether the Inkbird app can connect while Home Assistant is connected.
- Estimated finish: without a new estimate (thermometer off or out of range, a pulled probe, a stall being confirmed) the last one is held for 30 minutes, then the ETA goes back to `estimating`; with the probe in the station it shows `estimating` at once.
- A probe lying on a hot grate or falling out of the meat in the cooker can reach the goal: the cook is then `done` (sticky) and the device's own target alarm sounds too.
- A probe that warms up before it is put into the food (sun, warm counter, hot cooker air) can reach the 6 °C rise early or keep a start temperature that is too high, which delays or distorts the first estimate.
- After a pulled and re-seated probe the estimate from before is held for about 12–13 minutes (a probe that settles more slowly than in the simulations can still make the first new estimate early), see [Probe pulled or re-seated](#cooking-sessions).
- Stall thresholds and the Newton model are textbook values, not yet checked against real cooks with this device.
- Tested with **one** INT-11I-B (station firmware V1.1.4, probe firmware v1.1.4, from a BLE capture of that unit). The INT-11I-B-P and ISVT-11-B are untested.
- Several thermometers in one Home Assistant installation are untested (the services and the card take a `device_id` for that case).
- The card follows Home Assistant's language (English or German; other languages fall back to English) and unit system (°C or °F).

### Known issues

- A held finish time can lie in the past for up to 30 minutes (for example when the probe is pulled to rest just before the goal); the card then shows 0 min.
- When the fire dies on a large cut, a short false stall can be detected; afterwards *Estimating* is shown while the meat cools.
- After the goal is changed, pulling the probe can briefly bring back an estimate for the old goal.
- A failed write may be remembered across a reconnect, so a later identical change made in the Inkbird app is not recognised as a new cook.
- The count-up timer starts counting again after a Home Assistant restart or a reconnect.
- On narrow phones (under 360 px) the stepper row can overflow slightly.
- On German phones the label *Schätzung läuft* ("Estimating") wraps.
- Muting a ringing timer without a running cook needs the *Timer* section to be opened first.
- Screen readers may announce the changing finish time every minute.

## Protocol

Reverse engineered from the official app (Android 2.1.19, decompiled; iOS BLE capture); authentication and high target verified against the device on 2026-11-22. Service `ff00`:

- `ff01` (notify): bytes 0–1 probe temperature, u16 little endian, °F × 100. Byte 2 unknown.
- `ff03` (read, notify): status bits, least significant bit first per byte (0 probe connected, 1 probe charging, 3 too cold, 4 target reached / too hot, 7 and 15 over-temperature, 9 pre-alarm, 12 paired, 14 probe battery, 16 station charging, 24 authenticated, 27 timer alarm, 31 timer running).
- `ff04` (read): short history — byte 0 number of data bytes, bytes 2–5 start (unix seconds), then i16 °F × 100 per minute; `7ffe`/`7fff`/`8000` = no value.
- `2a19` (battery): byte 0 station %, byte 1 probe %.
- `ff02` (notify, write without response): frames `[len][cmd][payload]`, several per write or notification. The device answers here only after notifications are enabled on **all** notify characteristics; answers split over several notifications are joined.
- Authentication per connection: `01 fb` → device `07 fb` + 6 byte challenge → `08 fc` + 2 byte ms + 4 byte unix seconds (little endian) + a check byte = CRC-8/DVB-S2 over the 6 time bytes followed by CRC-8/DVB-S2(time bytes) and CRC-8/CDMA2000(challenge) → device `02 fc 00` (ok) or `02 fc 01`. Unauthenticated commands are answered with `02 fe 03`.
- Init: `07 19` + clock, then the queries `01 04`, `02 02 01`, `01 08`, `02 0a ff`, `01 0c`, `01 11`, `01 15`, `01 24`, `02 26 01`, `02 37 01`; each is answered with a frame of the same command byte.

How each command is confirmed:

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
| Alarm acknowledge | `02 0d 0f`, `03 29 0f 00`, `02 35 0f`, `03 27 01 00` | none; the status bits (`ff03`) show the result |
| Clock | `07 19 <s u32><ms u16>` | `05 20 <s>` seen in the capture, not awaited |

A state changes only on the device's answer, never optimistically. Details and test vectors: `custom_components/inkbird_thermometer/protocol.py` and `tests/test_protocol.py`.

## Tests

`python3 tests/test_protocol.py` runs the protocol tests without Home Assistant. The full suite needs the Home Assistant test helpers: `pytest-homeassistant-custom-component` up to Home Assistant 2026.10, `pytest-homeassistant` (same version as Home Assistant) from 2026.11 on; then `pytest` from the repository root. Before each release it is run locally against the minimum version from `hacs.json` and the current release (CI runs only hassfest and the HACS action). `ruff check .` and `ruff format --check .` use `ruff.toml`. The card tests (`tests/card_cook_test.mjs`, run by `tests/test_card.py`) need Node.js and are skipped without it.

## License

MIT
