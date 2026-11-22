/*
 * Inkbird cook card: food/doneness picker, cook progress, estimated finish
 * and the temperature curve of the running cook, for the inkbird_thermometer
 * integration. Plain custom element, no dependencies.
 *
 * Colours: Home Assistant theme variables only (and color-mix() of them).
 * Language follows Home Assistant (German for de*, English otherwise);
 * numbers and times use the HA locale (number_format, time_format).
 * Temperatures are shown in each entity's unit_of_measurement (HA unit system
 * as fallback); preset temperatures use the app's original deg F values,
 * service fields of start_cook are sent in deg C.
 *
 * Entities are found through the entity registry the frontend already has
 * (hass.entities): the device of `entity` (or `device_id`), then each of its
 * inkbird_thermometer entities by "<domain>.<translation_key>". Entity IDs
 * and names may be changed freely.
 *
 * Data:
 *  - presets: websocket inkbird_thermometer/presets (once per connection)
 *  - session start temperature (deg C): inkbird_thermometer/session
 *  - progress, finish, food, doneness, target, low, mode: entity states
 *  - remaining time: sensor.cook_eta (estimating | estimate | stall | done |
 *    unreachable; attribute method line | newton | curve, reached_at in
 *    done, risen: the rise note only while false, in unreachable asymptote
 *    and reason level | late); without that entity (older backend)
 *    sensor.cook_finish alone
 *  - forecast curve: attribute forecast of sensor.cook_eta in state estimate
 *    ([[unix s, deg C], ...] to the finish), drawn dashed after the curve
 *  - pre-alarm: select.pre_alarm (the device's answer; "off" or deg C
 *    option), else the session's pre_alarm (deg C option)
 *  - settings of a running custom cook: service update_cook (no new cook)
 *  - oven temperature: number.oven_temperature (0 = not set), offered in the
 *    start form and the running view only when that entity exists
 *  - curve: history/history_during_period of the temperature sensor from
 *    the session start, then the live states appended.
 *
 *  - device timer: number.timer_duration, button.start_countdown /
 *    start_count_up / reset_timer, sensor.timer_end (countdown end),
 *    binary_sensor.timer_running / timer_alarm; a count-up's elapsed time is
 *    counted from timer_running's last_changed (no entity has its start)
 *  - last doneness per food: localStorage (optional, every access guarded)
 *
 * Rendering: the markup is split into parts (<ib-part>). A render replaces
 * only the parts whose markup changed and never the part holding the focused
 * input, nor - while a finger or mouse button is down - the part holding the
 * pressed or focused button, so live values keep updating while typing and a
 * button under the finger is not replaced by an unrelated update. A render
 * never runs inside another one (focusout of a replaced button is deferred),
 * and a render error never leaves a service call half queued.
 */

const CARD_VERSION = "0.5.0b5";
const DOMAIN = "inkbird_thermometer";
const PRE_ALARMS = [0, 5, 10, 20, 30]; // deg C keys of the service
const PRE_ALARM_F = { 0: 0, 5: 9, 10: 18, 20: 36, 30: 54 };
const ALARM_KEYS = [
  "binary_sensor.target_reached",
  "binary_sensor.too_cold",
  "binary_sensor.pre_alarm_active",
  "binary_sensor.over_temperature",
  "binary_sensor.timer_alarm",
  "binary_sensor.probe_battery_alarm",
];
// Limits in the display unit.
const LIMITS = {
  "°C": { def: 60, min: 0, max: 150, gap: 10, ovenMin: 30, ovenMax: 300 },
  "°F": { def: 140, min: 32, max: 302, gap: 18, ovenMin: 86, ovenMax: 572 },
};
const CHART_W = 600;
const CHART_H = 200;
// Height of a chart label in % of the chart (0.8rem text; 180 px chart).
const LABEL_PCT = 12;
// Chart tween: new values glide over CHART_TWEEN_MS (eased); not when the
// chart was last shown more than CHART_TWEEN_STALE_MS ago (a large jump).
const CHART_TWEEN_MS = 600;
const CHART_TWEEN_STALE_MS = 90000;
// Forecast time axis: it ends at the finish, but at most FORECAST_SPAN times
// the elapsed cook time (at least FORECAST_MIN_MS) after now; the dashed
// line is cut at that edge.
const FORECAST_SPAN = 2;
const FORECAST_MIN_MS = 30 * 60000;
// Press-and-hold on a stepper: first repeat after REPEAT_DELAY, then every REPEAT_MS.
const REPEAT_DELAY = 400;
const REPEAT_MS = 110;
// Minimum rise before the backend estimates (README: 6 deg C), per unit.
const RISE = { "°C": 6, "°F": 11 };
const DONENESS_STORE = "inkbird-cook-card.doneness";
// Non-breaking space between a number and its unit (no "6 / °C" on phones).
const NB = "\u00a0";
const TIMER_KEYS = {
  duration: "number.timer_duration",
  countdown: "button.start_countdown",
  countUp: "button.start_count_up",
  reset: "button.reset_timer",
  end: "sensor.timer_end",
  running: "binary_sensor.timer_running",
  alarm: "binary_sensor.timer_alarm",
};

const STRINGS = {
  de: {
    connected: "Verbunden",
    disconnected: "Getrennt",
    probe: "Fühler",
    station: "Station",
    start: "Start",
    ovenOptional: "Garraum (optional)",
    oven: "Garraum",
    off: "Aus",
    on: "An",
    target: "Ziel",
    low: "Untergrenze",
    preAlarm: "Vorwarnung",
    settings: "Einstellungen",
    apply: "Übernehmen",
    applied: "Übernommen",
    now: "jetzt",
    range: "Bereich",
    inRange: "Im Bereich",
    finishAt: "Fertig",
    remaining: "Noch",
    status: "Status",
    high: "Obergrenze",
    duration: "Dauer",
    estimating: "Schätzung läuft",
    estimatingNote: "(ab {rise})",
    stall: "Plateau",
    stallHint: "Kerntemperatur steht, dauert länger",
    chart: "Temperaturverlauf",
    ovenNote: "(mit Garraum)",
    curveNote: "(Kurve)",
    unreachableLevel: "Kurve flacht bei ≈{temp} ab – Ziel wohl nicht erreichbar",
    unreachableLate: "Ziel erst sehr spät – Zeit nicht schätzbar",
    done: "fertig",
    mute: "Alarm stummschalten",
    finish: "Garen beenden",
    failed: "Fehlgeschlagen",
    mode: "Modus",
    modeTarget: "Ziel",
    modeRange: "Bereich",
    modeLow: "Nur Untergrenze",
    timer: "Timer",
    countdown: "Countdown",
    countUp: "Hochzählen",
    resetTimer: "Zurücksetzen",
    timerDone: "Abgelaufen",
    editorDevice: "Thermometer",
    editorHelp: "Leer: das einzige Thermometer wird automatisch verwendet",
    editorFallback: "Geräte-ID (leer = automatisch)",
  },
  en: {
    connected: "Connected",
    disconnected: "Disconnected",
    probe: "Probe",
    station: "Station",
    start: "Start",
    ovenOptional: "Oven (optional)",
    oven: "Oven",
    off: "Off",
    on: "On",
    target: "Target",
    low: "Lower limit",
    preAlarm: "Pre-alarm",
    settings: "Settings",
    apply: "Apply",
    applied: "Applied",
    now: "now",
    range: "Range",
    inRange: "In range",
    finishAt: "Ready at",
    remaining: "Remaining",
    status: "Status",
    high: "Upper limit",
    duration: "Duration",
    estimating: "Estimating",
    estimatingNote: "(after {rise} rise)",
    stall: "Stall",
    stallHint: "Core temperature plateau, takes longer",
    chart: "Temperature curve",
    ovenNote: "(oven-based)",
    curveNote: "(curve)",
    unreachableLevel: "Levelling off at ≈{temp} – target likely out of reach",
    unreachableLate: "Target very late – time can't be estimated",
    done: "done",
    mute: "Mute alarm",
    finish: "Finish cook",
    failed: "Failed",
    mode: "Mode",
    modeTarget: "Target",
    modeRange: "Range",
    modeLow: "Lower limit only",
    timer: "Timer",
    countdown: "Count down",
    countUp: "Count up",
    resetTimer: "Reset",
    timerDone: "Time's up",
    editorDevice: "Thermometer",
    editorHelp: "Empty: the only thermometer is used automatically",
    editorFallback: "Device ID (empty = automatic)",
  },
};

// ------------------------------------------------------------ pure helpers

function esc(value) {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );
}

// Language, locale, unit and strings of a hass object.
function localeOf(hass) {
  const raw = (hass && ((hass.locale && hass.locale.language) || hass.language)) || "en";
  const lang = String(raw).toLowerCase().startsWith("de") ? "de" : "en";
  let locale = String(raw);
  try {
    Intl.NumberFormat(locale);
  } catch (_err) {
    locale = lang;
  }
  // unit: HA unit system, the fallback for entities without a unit.
  const unitRaw = hass && hass.config && hass.config.unit_system && hass.config.unit_system.temperature;
  const unit = unitRaw === "°F" ? "°F" : "°C";
  const timeFormat = (hass && hass.locale && hass.locale.time_format) || "language";
  const numberFormat = (hass && hass.locale && hass.locale.number_format) || "language";
  return { lang, locale, unit, timeFormat, numberFormat, t: STRINGS[lang] };
}

// Temperature unit of an entity (unit_of_measurement), else the fallback.
function unitOf(state, fallback = "°C") {
  const u = state && state.attributes && state.attributes.unit_of_measurement;
  return u === "°F" || u === "°C" ? u : fallback;
}

function convertTemp(value, from, to) {
  if (value === null || value === undefined || from === to) return value;
  return to === "°F" ? cToF(value) : fToC(value);
}

// Locale and options for numbers after hass.locale.number_format.
const NUMBER_LOCALES = { comma_decimal: "en-US", decimal_comma: "de-DE", space_comma: "fr-FR" };
function numberLocale(loc) {
  if (typeof loc === "string") return [loc, {}];
  const l = loc || {};
  switch (l.numberFormat) {
    case "system":
      return [undefined, {}];
    case "none":
      return [l.locale, { useGrouping: false }];
    default:
      return [NUMBER_LOCALES[l.numberFormat] || l.locale || "en", {}];
  }
}

// loc: localeOf() result (or a plain locale string).
function fmt(value, digits = 0, loc = "en") {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
  const [locale, extra] = numberLocale(loc);
  return Number(value).toLocaleString(locale, {
    ...extra,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function num(state) {
  if (!state || state.state === "unavailable" || state.state === "unknown") return null;
  const v = Number(state.state);
  return Number.isFinite(v) ? v : null;
}

function known(state) {
  return !!state && state.state !== "unavailable" && state.state !== "unknown" && state.state !== "";
}

// Does the browser's own locale use a 12-hour clock?
function systemUses12h() {
  try {
    const o = new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions();
    if (o.hourCycle) return o.hourCycle === "h11" || o.hourCycle === "h12";
    return !!o.hour12;
  } catch (_err) {
    return false;
  }
}

// Time of day after hass.locale.time_format: "language" (default of the
// language), "system" (browser default), "12" or "24".
function clock(date, loc = localeOf(null)) {
  const opts = { hour: loc.lang === "de" ? "2-digit" : "numeric", minute: "2-digit" };
  if (loc.timeFormat === "12") opts.hour12 = true;
  else if (loc.timeFormat === "24") opts.hour12 = false;
  else if (loc.timeFormat === "system") opts.hour12 = systemUses12h();
  return date.toLocaleTimeString(loc.locale, opts);
}

// Remaining time: "N min" below an hour, then "H:MM h" (de) / "H h M min" (en).
function remainingText(minutes, loc = localeOf(null)) {
  if (minutes < 60) return `${minutes}${NB}min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return loc.lang === "de" ? `${h}:${String(m).padStart(2, "0")}${NB}h` : `${h}${NB}h ${m}${NB}min`;
}

const cToF = (c) => c * 1.8 + 32;
const fToC = (f) => (f - 32) / 1.8;

// Display-unit value -> deg C for the start_cook service.
function toServiceC(value, unit, digits = 1) {
  const c = unit === "°F" ? fToC(value) : value;
  const k = 10 ** digits;
  return Math.round(c * k) / k;
}

// Device and its entities ("<domain>.<translation_key>" -> entity_id).
function findEntities(hass, config) {
  const reg = (hass && hass.entities) || {};
  let deviceId = config.device_id || null;
  if (!deviceId && config.entity && reg[config.entity]) deviceId = reg[config.entity].device_id || null;
  if (!deviceId && !config.entity) {
    const devices = new Set(
      Object.values(reg)
        .filter((e) => e.platform === DOMAIN && e.device_id)
        .map((e) => e.device_id)
    );
    if (devices.size === 1) deviceId = [...devices][0];
  }
  const ids = {};
  if (deviceId) {
    for (const e of Object.values(reg)) {
      if (e.device_id !== deviceId || e.platform !== DOMAIN || !e.translation_key) continue;
      const key = `${e.entity_id.split(".")[0]}.${e.translation_key}`;
      if (!ids[key]) ids[key] = e.entity_id;
    }
  }
  // device_id wins: `entity` only when it belongs to that device (or there
  // is no device_id).
  const entityDevice = config.entity && reg[config.entity] ? reg[config.entity].device_id : null;
  if (config.entity && (!config.device_id || entityDevice === config.device_id)) ids["sensor.temperature"] = config.entity;
  return { deviceId, ids };
}

// Oven field text (display unit) -> 0 (empty = not set), whole degrees, or
// null (invalid). A comma is accepted as decimal separator.
function ovenInput(text, unit = "°C") {
  const s = String(text ?? "").trim().replace(",", ".");
  if (s === "") return 0;
  const v = Number(s);
  const lim = LIMITS[unit] || LIMITS["°C"];
  return Number.isFinite(v) && v >= lim.ovenMin && v <= lim.ovenMax ? Math.round(v) : null;
}

// Custom mode of the selection: "target" | "range" | "low" (service modes).
// sel.lowOn (older callers) means range.
function customMode(sel) {
  if (sel.mode === "range" || sel.mode === "low" || sel.mode === "target") return sel.mode;
  return sel.lowOn ? "range" : "target";
}

// Remembered doneness per food key (localStorage, optional).
function storedDoneness() {
  try {
    const raw = globalThis.localStorage && globalThis.localStorage.getItem(DONENESS_STORE);
    const all = raw ? JSON.parse(raw) : {};
    return all && typeof all === "object" && !Array.isArray(all) ? all : {};
  } catch (_err) {
    return {};
  }
}

function storeDoneness(foodKey, index) {
  if (!foodKey || !Number.isInteger(index)) return;
  try {
    const all = storedDoneness();
    if (all[foodKey] === index) return;
    all[foodKey] = index;
    globalThis.localStorage.setItem(DONENESS_STORE, JSON.stringify(all));
  } catch (_err) {
    // No storage (private mode, blocked): the app default is used next time.
  }
}

// Doneness to preselect for a food: the remembered one if the food has it,
// else the app default.
function initialDoneness(food) {
  if (!food) return null;
  const remembered = storedDoneness()[food.key];
  if (Number.isInteger(remembered) && food.doneness.some((d) => d.index === remembered)) return remembered;
  return food.default_doneness !== null && food.default_doneness !== undefined ? food.default_doneness : null;
}

// Clock-style duration: "M:SS" below an hour, else "H:MM:SS".
function durationText(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

// Device timer view: { running, countdown, alarm, text } (text "" when idle).
function timerView(st, now, t = STRINGS.en) {
  const on = (s) => !!s && s.state === "on";
  const running = on(st.running);
  const alarm = on(st.alarm);
  const end = known(st.end) ? Date.parse(st.end.state) : NaN;
  if (alarm && !running) return { running, countdown: false, alarm, text: t.timerDone };
  if (!running) return { running, countdown: false, alarm, text: "" };
  if (Number.isFinite(end)) {
    return { running, countdown: true, alarm, text: end > now ? durationText(end - now) : t.timerDone };
  }
  const since = Date.parse((st.running && (st.running.last_changed || st.running.last_updated)) || "");
  return { running, countdown: false, alarm, text: Number.isFinite(since) ? durationText(now - since) : "—" };
}

// Service call of the picker selection (start_cook fields in deg C).
// sel.target / sel.low / sel.oven are in the display unit.
// unit: unit shown for target/low, ovenUnit: unit shown in the oven field.
function startPayload(sel, presets, unit = "°C", ovenUnit = unit) {
  if (!presets || sel.food === null || sel.food === undefined) return null;
  if (sel.ovenBad) return null;
  const oven = ovenInput(sel.oven, ovenUnit);
  if (oven === null) return null;
  let data;
  if (sel.food === presets.custom_index) {
    const mode = customMode(sel);
    if (mode === "low") {
      // Lower limit only: no target, no pre-alarm (it warns before a target).
      data = { food_index: sel.food, low: toServiceC(sel.low, unit), mode: "low", pre_alarm: "off" };
    } else {
      data = {
        food_index: sel.food,
        target: toServiceC(sel.target, unit),
        mode,
        // Pre-alarm with a target alone only (range: off, as in the app).
        pre_alarm: mode === "target" && sel.pre ? String(sel.pre) : "off",
      };
      if (mode === "range") data.low = toServiceC(sel.low, unit);
    }
  } else {
    const food = presets.foods[sel.food];
    const entry = food && food.doneness.find((d) => d.index === sel.doneness);
    if (!entry) return null;
    // The integration sends the preset's exact deg F value for this deg C.
    data = {
      food_index: sel.food,
      doneness: entry.index,
      target: entry.celsius,
      mode: "target",
      pre_alarm: "off",
    };
  }
  if (oven) data.oven_temperature = toServiceC(oven, ovenUnit, 0);
  return data;
}

// Remaining-time display: { finish, left, note, hint, done } as HTML-safe text.
// eta: cook_eta state or undefined when the entity does not exist.
// unit: temperature unit of the minimum rise named while estimating.
// goal: the cook's goal in the display unit (the asymptote near it with one
// decimal).
function etaView(eta, finishState, now, loc = localeOf(null), unit = loc.unit, goal = null) {
  const t = loc.t || STRINGS.en;
  const u = unit === "°F" ? "°F" : "°C";
  const riseNote = t.estimatingNote.replace("{rise}", `+${RISE[u]}${NB}${u}`);
  const finish = known(finishState) ? Date.parse(finishState.state) : NaN;
  const hasFinish = Number.isFinite(finish);
  const at = hasFinish ? clock(new Date(finish), loc) : "—";
  const left = hasFinish ? remainingText(remainingMinutes(finish, now), loc) : "—";
  if (eta === undefined) return { finish: at, left, note: "", hint: "", done: "" };
  switch (eta.state) {
    case "estimating":
      // The rise note only before the rise (attribute risen; an older
      // backend without it: always, as before). After the rise the rate
      // still needs its first minute of readings past the probe's settling.
      return { finish: "—", left: t.estimating, note: eta.attributes && eta.attributes.risen === true ? "" : riseNote, hint: "", done: "" };
    case "stall":
      return { finish: "—", left: t.stall, note: "", hint: t.stallHint, done: "" };
    case "estimate":
      return {
        finish: at,
        left,
        // The note line is kept (empty) for every estimate: switching
        // between line and curve / oven does not move the layout.
        reserve: true,
        // Newton with the oven temperature, or the curve model without one.
        note: !hasFinish || !eta.attributes ? "" : eta.attributes.method === "newton" ? t.ovenNote : eta.attributes.method === "curve" ? t.curveNote : "",
        hint: "",
        done: "",
      };
    case "unreachable": {
      // No time: the curve levels off at or below the goal (reason level,
      // with the asymptote - one decimal when it is within about 2 deg C of
      // the goal, so "≈ 70" never reads like the goal itself), or the goal
      // comes so late the time is too uncertain (late).
      const attrs = eta.attributes || {};
      const a = Number(attrs.asymptote);
      const level = attrs.reason === "level" || (attrs.reason === undefined && Number.isFinite(a) && goal !== null && (u === "°F" ? cToF(a) : a) <= goal);
      if (!level || !Number.isFinite(a)) {
        return { finish: "—", left: "—", note: "", hint: "", done: "", unreachable: t.unreachableLate };
      }
      const value = u === "°F" ? cToF(a) : a;
      const near = goal !== null && Math.abs(value - goal) < (u === "°F" ? 3.6 : 2);
      const shown = `${NB}${fmt(value, near ? 1 : 0, loc)}${NB}${u}`;
      return { finish: "—", left: "—", note: "", hint: "", done: "", unreachable: t.unreachableLevel.replace("{temp}", shown) };
    }
    case "done": {
      const reached = Date.parse((eta.attributes && eta.attributes.reached_at) || "");
      const done = Number.isFinite(reached) ? `${t.done} · ${clock(new Date(reached), loc)}` : t.done;
      return { finish: "—", left: "—", note: "", hint: "", done };
    }
    default:
      return { finish: "—", left: "—", note: "", hint: "", done: "" };
  }
}

function remainingMinutes(finish, now) {
  return Math.max(0, Math.ceil((finish - now) / 60000));
}

// Forecast of cook_eta (state estimate only) -> [[ms, value in unit], ...];
// [] without one. The backend sends deg C.
function forecastPoints(eta, unit = "°C") {
  const raw = eta && eta.state === "estimate" && eta.attributes ? eta.attributes.forecast : null;
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const p of raw) {
    const t = Array.isArray(p) ? Number(p[0]) * 1000 : NaN;
    const c = Array.isArray(p) ? Number(p[1]) : NaN;
    if (Number.isFinite(t) && Number.isFinite(c)) out.push([t, unit === "°F" ? cToF(c) : c]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}

// Forecast re-anchored on the newest reading: the backend's forecast starts
// at the last per-minute curve point (it changes once a minute, not with
// every reading), so the newest reading can lie off it. Between that
// reading and the end (finish, goal) the forecast is rescaled in value -
// v' = v_last + (F(t) - F(t_last)) * (goal - v_last) / (goal - F(t_last)) -
// so it starts exactly at the reading, still ends at (finish, goal) and
// keeps the model's shape (a straight line stays straight, Newton's
// exponential keeps its time constant). [] when the reading is at or after
// the end or at or above the goal. last: [ms, value]; forecast: forecastPoints().
function reanchorForecast(forecast, last) {
  if (!forecast.length || !last) return [];
  const [tl, vl] = last;
  const end = forecast[forecast.length - 1];
  // At or after the finish, or at or above the goal: nothing ahead (no
  // falling line).
  if (tl >= end[0] || vl >= end[1]) return [];
  // Forecast value at the reading's time: interpolated; before the
  // forecast starts, its first segment extended back (one point: its value).
  let ft = forecast[0][1];
  if (forecast.length > 1 && tl < forecast[0][0]) {
    const [[ta, va], [tb, vb]] = forecast;
    ft = va - ((vb - va) * (ta - tl)) / (tb - ta);
  }
  for (let i = 1; i < forecast.length; i++) {
    const [ta, va] = forecast[i - 1];
    const [tb, vb] = forecast[i];
    if (tl >= ta && tl <= tb) {
      ft = va + ((vb - va) * (tl - ta)) / (tb - ta);
      break;
    }
  }
  const span = end[1] - ft;
  const scale = Math.abs(span) > 1e-9 ? (end[1] - vl) / span : null;
  const out = [[tl, vl]];
  for (const [t, v] of forecast) {
    if (t <= tl) continue;
    // Degenerate (forecast flat at the reading's time): straight line.
    const value = scale === null ? vl + ((end[1] - vl) * (t - tl)) / (end[0] - tl) : vl + (v - ft) * scale;
    out.push([t, value]);
  }
  return out;
}

// Pre-alarm in deg C (service option) from select.pre_alarm ("off", "5", ...)
// or, without a usable state, from the session (deg C option); 0 = off.
function preAlarmKey(selectState, session) {
  if (selectState && selectState.state === "off") return 0;
  const v = Number(selectState && selectState.state);
  if (PRE_ALARMS.includes(v)) return v;
  const s = Number(session && session.pre_alarm);
  return PRE_ALARMS.includes(s) ? s : 0;
}

// Pre-alarm distance below the target in the display unit.
function preAlarmDelta(key, unit = "°C") {
  return unit === "°F" ? PRE_ALARM_F[key] || 0 : key || 0;
}

// update_cook fields of the running view's settings (values in the display
// unit, sent in deg C): only what differs from base (the running settings,
// _runningSettings), so an untouched value keeps the device's exact deg F
// (a rounded deg C would move 146 deg F to 145). A bound the running mode
// does not use is always sent (base only has a default for it). Lower limit
// only: no target. Pre-alarm only with a target alone (as in the Inkbird
// app, INT11iCustomPresetActivity): range and lower limit send it off when
// one is set. Without base: all.
function updatePayload(edit, unit = "°C", base = null) {
  const mode = customMode(edit);
  const from = base ? customMode(base) : null;
  const data = {};
  if (mode !== from) data.mode = mode;
  const usesHigh = (m) => m === "target" || m === "range";
  const usesLow = (m) => m === "range" || m === "low";
  if (usesHigh(mode) && (!base || !usesHigh(from) || edit.target !== base.target)) data.target = toServiceC(edit.target, unit);
  if (usesLow(mode) && (!base || !usesLow(from) || edit.low !== base.low)) data.low = toServiceC(edit.low, unit);
  if (mode !== "target") {
    if (!base || base.pre) data.pre_alarm = "off";
  } else if (!base || edit.pre !== base.pre) data.pre_alarm = edit.pre ? String(edit.pre) : "off";
  return data;
}

// History (compressed or full format) -> [[ms, value], ...], oldest first.
function historyPoints(list) {
  const out = [];
  for (const item of list || []) {
    const v = Number(item.s ?? item.state);
    const t =
      item.lu !== undefined
        ? item.lu * 1000
        : Date.parse(item.last_updated || item.last_changed || "");
    if (Number.isFinite(v) && Number.isFinite(t)) out.push([t, v]);
  }
  out.sort((a, b) => a[0] - b[0]);
  return out;
}

// SVG path data of the curve in a CHART_W x CHART_H box. extra: further
// values (range bounds, lower limit, pre-alarm) that must be in view; their y
// in extraY. tail: forecast points; its path (tail) starts at the newest
// measured point and takes the forecast points after it.
function curveGeometry(points, t0, t1, goal, extra = [], tail = []) {
  if (!points.length) return null;
  const ahead = forecastAhead(points[points.length - 1], tail, t1);
  const values = [...points, ...ahead].map((p) => p[1]);
  if (goal !== null && goal !== undefined) values.push(goal);
  const marks = extra.filter((v) => v !== null && v !== undefined && Number.isFinite(Number(v)));
  values.push(...marks);
  let lo = Math.min(...values);
  let hi = Math.max(...values);
  const pad = Math.max(2, (hi - lo) * 0.08);
  lo = Math.floor(lo - pad);
  hi = Math.ceil(hi + pad);
  return chartGeometry({ pts: points, t0, t1, lo, hi, goal, extra, tail });
}

// Forecast points after the newest measured one, cut at t1 (the point at t1
// interpolated).
function forecastAhead(last, tail, t1) {
  const ahead = [];
  let prev = last;
  for (const p of tail) {
    if (p[0] <= last[0]) continue;
    if (p[0] > t1) {
      if (prev[0] < t1) ahead.push([t1, prev[1] + ((p[1] - prev[1]) * (t1 - prev[0])) / (p[0] - prev[0])]);
      break;
    }
    ahead.push(p);
    prev = p;
  }
  return ahead;
}

// Geometry of a chart model with a given scale: { pts, t0, t1, lo, hi, goal,
// extra, tail } (data space) -> path data and positions in the CHART_W x
// CHART_H box. Used for the markup and for every frame of the tween.
function chartGeometry(m) {
  const { pts: points, t0, t1, lo, hi, goal } = m;
  const extra = m.extra || [];
  if (!points.length) return null;
  const last = points[points.length - 1];
  const ahead = forecastAhead(last, m.tail || [], t1);
  const span = Math.max(1, t1 - t0);
  const x = (t) => ((Math.min(Math.max(t, t0), t1) - t0) / span) * CHART_W;
  const y = (v) => CHART_H - ((v - lo) / Math.max(1e-9, hi - lo)) * CHART_H;
  const pts = points.map(([t, v]) => `${x(t).toFixed(1)},${y(v).toFixed(1)}`);
  const line = `M${pts.join("L")}`;
  const future = ahead.length ? `M${[last, ...ahead].map(([t, v]) => `${x(t).toFixed(1)},${y(v).toFixed(1)}`).join("L")}` : "";
  const area = `${line}L${x(last[0]).toFixed(1)},${CHART_H}L${x(points[0][0]).toFixed(1)},${CHART_H}Z`;
  const goalY = goal === null || goal === undefined ? null : y(goal);
  const extraY = extra.map((v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : y(v)));
  const tip = ahead.length ? ahead[ahead.length - 1] : null;
  return { line, area, lo, hi, goalY, extraY, tail: future, nowX: ahead.length ? x(last[0]) : null, tipY: tip ? y(tip[1]) : null, dot: [x(last[0]), y(last[1])] };
}

// Label positions: specs [{ y (box units), side }] in drawing order -> [{ at
// (% of the chart), below }]. Just above the line; below it when the line is
// at the very top or the space above is taken by an earlier label; below the
// lowest label it would overlap otherwise. side "above" / "below" forces the
// side. Never below the chart (100 %). LABEL_PCT: label height in %.
function placeLabels(specs) {
  const placed = [];
  return specs.map(({ y, side = "" }) => {
    const pct = (y / CHART_H) * 100;
    const free = (top) => !placed.some(([a, b]) => top < b && a < top + LABEL_PCT);
    let top = pct - LABEL_PCT;
    let at = pct;
    let below = side === "below";
    if (below || (side !== "above" && (top < 0 || !free(top)))) {
      below = true;
      top = pct;
      if (!side && !free(top)) top = at = Math.max(...placed.map(([, b]) => b));
      if (top + LABEL_PCT > 100) top = at = 100 - LABEL_PCT;
    }
    placed.push([top, top + LABEL_PCT]);
    return { at, below };
  });
}

// ------------------------------------------------------------ chart tween

// Value of points a (oldest first) at time t: interpolated; before / after
// it, its first / last value.
function valueAt(a, t) {
  if (t <= a[0][0]) return a[0][1];
  for (let i = 1; i < a.length; i++) {
    if (t <= a[i][0]) {
      const [ta, va] = a[i - 1];
      const [tb, vb] = a[i];
      return tb === ta ? vb : va + ((vb - va) * (t - ta)) / (tb - ta);
    }
  }
  return a[a.length - 1][1];
}

// Points between a and b at k (0 = a, 1 = b), in b's length: each point of b
// starts where a was at its time (a resampled onto b's times); points beyond
// a's end grow out of a's last point. A common prefix is taken as it is.
function tweenPoints(a, b, k) {
  if (!a || !a.length || k >= 1) return b.slice();
  const out = [];
  let i = 0;
  while (i < b.length && i < a.length && a[i][0] === b[i][0] && a[i][1] === b[i][1]) out.push(b[i++]);
  const aEnd = a[a.length - 1];
  for (; i < b.length; i++) {
    const [t, v] = b[i];
    const from = t > aEnd[0] ? aEnd : [t, valueAt(a, t)];
    out.push([from[0] + (t - from[0]) * k, from[1] + (v - from[1]) * k]);
  }
  return out;
}

const lerp = (a, b, k) => (a === null || a === undefined || b === null || b === undefined ? b : a + (b - a) * k);

// Chart model between a and b at k: scale (t1, lo, hi), goal and marks, the
// measured points and the forecast, all in data space.
function tweenChart(a, b, k) {
  return {
    ...b,
    t1: lerp(a.t1, b.t1, k),
    lo: lerp(a.lo, b.lo, k),
    hi: lerp(a.hi, b.hi, k),
    goal: lerp(a.goal, b.goal, k),
    extra: b.extra.map((v, i) => lerp(a.extra[i], v, k)),
    pts: tweenPoints(a.pts, b.pts, k),
    tail: tweenPoints(a.tail.length ? a.tail : a.pts.slice(-1), b.tail, k),
  };
}

// Ease in and out (cubic).
function ease(k) {
  return k < 0.5 ? 4 * k * k * k : 1 - (-2 * k + 2) ** 3 / 2;
}

// What changes when the chart shows a new model: "first" (nothing shown, a
// new cook, the history arrived: another first point), "same" (nothing to move: tick-only renders), "structure"
// (other elements), "stale" (last shown long ago, hidden page), "reduced"
// (prefers-reduced-motion), else "animate".
function chartTweenPlan(shown, next, { now, shownAt, reduced, hidden }) {
  if (!shown || !next || shown.t0 !== next.t0 || shown.head !== next.head) return "first";
  if (shown.sig === next.sig) return "same";
  if (shown.structure !== next.structure) return "structure";
  if (hidden || now - shownAt > CHART_TWEEN_STALE_MS) return "stale";
  if (reduced) return "reduced";
  return "animate";
}

// ------------------------------------------------------------ in-place updates

// Same node structure (types, tags, child counts), recursively.
function sameShape(a, b) {
  if (a.nodeType !== b.nodeType) return false;
  if (a.nodeType !== 1) return true;
  if (a.tagName !== b.tagName || a.childNodes.length !== b.childNodes.length) return false;
  for (let i = 0; i < a.childNodes.length; i++) if (!sameShape(a.childNodes[i], b.childNodes[i])) return false;
  return true;
}

// Copies text and attributes of b onto a (same shape).
function copyValues(a, b) {
  if (a.nodeType !== 1) {
    if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue;
    return;
  }
  for (const { name } of [...a.attributes]) if (!b.hasAttribute(name)) a.removeAttribute(name);
  for (const { name, value } of [...b.attributes]) {
    if (a.getAttribute(name) === value) continue;
    a.setAttribute(name, value);
    // An input's shown value is its property once typed into (the attribute
    // only sets the default): follow a new value (focused parts are skipped).
    if (name === "value" && a.tagName === "INPUT") a.value = value;
  }
  for (let i = 0; i < a.childNodes.length; i++) copyValues(a.childNodes[i], b.childNodes[i]);
}

// Updates the children of el to markup in place when only values differ;
// false when the structure differs or there is no DOM parser (caller
// replaces the markup).
function morphPart(el, markup) {
  let source;
  try {
    const tpl = document.createElement("template");
    if (!tpl || !tpl.content) return false;
    tpl.innerHTML = markup;
    source = tpl.content;
  } catch (_err) {
    return false;
  }
  const a = el.childNodes;
  const b = source.childNodes;
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!sameShape(a[i], b[i])) return false;
  for (let i = 0; i < a.length; i++) copyValues(a[i], b[i]);
  return true;
}

// Markup with parts: part(key, html) returns a placeholder; assemble()
// gives the frame (placeholders only), the parts and the full markup.
function partBuilder() {
  const parts = {};
  const order = [];
  return {
    part(key, html) {
      parts[key] = html;
      order.push(key);
      return `\u0000${key}\u0000`;
    },
    assemble(frame) {
      const html = frame.replace(/\u0000([^\u0000]+)\u0000/g, (_m, k) => `<ib-part data-part="${k}">${parts[k]}</ib-part>`);
      return { frame: `${frame}|${order.join(",")}`, parts, html };
    },
  };
}

// ------------------------------------------------------------ card

const STYLE = `
  :host { display: block; }
  ib-part { display: contents; }
  ha-card { container-type: inline-size; padding: 16px; box-sizing: border-box; display: flex; flex-direction: column; gap: 16px; color: var(--primary-text-color); }
  button { font: inherit; color: inherit; cursor: pointer; border: none; -webkit-tap-highlight-color: transparent; }
  button:focus-visible { outline: 2px solid var(--primary-color); outline-offset: 2px; }
  button[disabled] { cursor: default; opacity: 0.45; }

  .head { display: flex; align-items: flex-end; gap: 16px; padding-bottom: 4px; }
  .temp { display: flex; align-items: baseline; gap: 4px; font-variant-numeric: tabular-nums; line-height: 1; }
  .temp .value { font-size: 3.25rem; font-weight: 500; letter-spacing: -0.02em; }
  .temp .unit { font-size: 1.25rem; color: var(--secondary-text-color); }
  .temp { flex: none; }
  .meta { margin-left: auto; min-width: 0; display: flex; flex-direction: column; align-items: flex-end; gap: 4px; font-size: 0.85rem; color: var(--secondary-text-color); font-variant-numeric: tabular-nums; text-align: right; }
  .conn { display: inline-flex; align-items: center; gap: 6px; max-width: 100%; min-width: 0; }
  .conn .txt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .conn .dot { flex: none; }
  .conn .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--primary-color); }
  .off .conn .dot { background: var(--disabled-text-color, var(--secondary-text-color)); }
  .bats { display: flex; flex-wrap: wrap; justify-content: flex-end; column-gap: 12px; row-gap: 2px; }
  .bats span { white-space: nowrap; }
  .off .temp .value { color: var(--secondary-text-color); }
  .offline-food { font-size: 0.95rem; color: var(--secondary-text-color); }

  .label { font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.06em; color: var(--secondary-text-color); margin-bottom: 8px; }
  .foods { display: grid; grid-template-columns: repeat(auto-fill, minmax(128px, 1fr)); gap: 8px; }
  .tile, .chip, .step, .toggle { min-height: 44px; border-radius: 12px; background: var(--secondary-background-color); border: 1px solid transparent; padding: 8px 12px; text-align: left; line-height: 1.2; }
  .tile { font-size: 0.95rem; overflow-wrap: anywhere; hyphens: auto; }
  .chips.doneness { display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); }
  .tile.sel, .chip.sel, .toggle.sel { background: color-mix(in srgb, var(--primary-color) 18%, var(--card-background-color, var(--ha-card-background))); border-color: var(--primary-color); }
  .tile.custom { font-weight: 500; }
  .chips { display: flex; flex-wrap: wrap; gap: 8px; }
  .chip { display: inline-flex; flex-direction: column; justify-content: center; gap: 2px; min-width: 88px; }
  .chip .c { font-size: 1.05rem; font-weight: 500; font-variant-numeric: tabular-nums; }
  .chip .n { font-size: 0.8rem; color: var(--secondary-text-color); }
  .chip.small { min-width: 64px; align-items: center; }
  .options { display: flex; flex-direction: column; gap: 16px; }
  .row { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
  .stepper { display: inline-flex; align-items: center; gap: 8px; }
  .stepper { gap: 6px; }
  .step { width: 48px; padding: 0; text-align: center; font-size: 1.05rem; font-weight: 500; line-height: 1; font-variant-numeric: tabular-nums; }
  .step.big { background: color-mix(in srgb, var(--primary-text-color) 6%, var(--secondary-background-color)); }
  [data-repeat] { touch-action: manipulation; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
  .stepper .val { min-width: 84px; text-align: center; font-size: 1.6rem; font-weight: 500; font-variant-numeric: tabular-nums; }
  .primary { min-height: 52px; border-radius: 14px; background: var(--primary-color); color: var(--text-primary-color); font-size: 1.05rem; font-weight: 500; padding: 0 24px; }
  .secondary { min-height: 48px; border-radius: 14px; background: var(--secondary-background-color); color: var(--primary-text-color); font-size: 1rem; padding: 0 20px; }
  button.alarm { min-height: 48px; border-radius: 14px; background: var(--error-color); color: var(--text-primary-color); font-size: 1rem; font-weight: 500; padding: 0 20px; }
  .idle { display: grid; gap: 16px; }
  .idle .side { display: flex; flex-direction: column; gap: 16px; }
  .idle .start { width: 100%; }
  .error { font-size: 0.9rem; color: var(--error-color); }
  .sr { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }

  .run, .run .left { display: grid; gap: 16px; }
  .what .food { font-size: 1.35rem; font-weight: 500; }
  .what .sub { font-size: 0.95rem; color: var(--secondary-text-color); margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .pill { display: inline-block; margin-left: 8px; font-size: 0.75rem; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; color: var(--primary-color); border: 1px solid currentColor; border-radius: 999px; padding: 1px 8px; vertical-align: middle; }
  .bar { height: 14px; border-radius: 7px; background: color-mix(in srgb, var(--primary-color) 14%, var(--secondary-background-color)); overflow: hidden; }
  .bar .fill { width: 100%; height: 100%; background: var(--primary-color); transform-origin: left center; transition: transform 0.6s ease; }
  .ends { display: flex; justify-content: space-between; margin-top: 6px; font-size: 0.85rem; color: var(--secondary-text-color); font-variant-numeric: tabular-nums; }
  .ends .pct { font-size: 1.1rem; font-weight: 500; color: var(--primary-text-color); }
  .eta { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; min-height: 5.75rem; align-content: start; contain: layout; }
  .eta .v { font-size: 1.6rem; font-weight: 500; font-variant-numeric: tabular-nums; }
  .eta .wide { grid-column: 1 / -1; }
  .eta .v.unreachable { font-size: 1.15rem; line-height: 1.3; }
  .eta .note { font-size: 0.85rem; font-weight: 400; color: var(--secondary-text-color); margin-top: 2px; white-space: nowrap; }
  .eta .hint { grid-column: 1 / -1; font-size: 0.85rem; color: var(--secondary-text-color); }
  .oven .row { gap: 8px; }
  .oven input { width: 96px; min-height: 44px; box-sizing: border-box; border-radius: 12px; border: 1px solid var(--divider-color); background: var(--secondary-background-color); color: var(--primary-text-color); font: inherit; font-size: 1.1rem; font-variant-numeric: tabular-nums; padding: 0 12px; }
  .oven input:focus-visible { outline: 2px solid var(--primary-color); outline-offset: 2px; }
  .oven input:invalid { border-color: var(--error-color); }
  .oven .u { color: var(--secondary-text-color); }
  .chart { position: relative; height: 180px; contain: layout; }
  .chart svg { display: block; width: 100%; height: 100%; overflow: visible; }
  .chart .mark { position: absolute; left: 4px; transform: translateY(calc(-100% - 2px)); font-size: 0.8rem; font-weight: 500; color: var(--primary-text-color); font-variant-numeric: tabular-nums; white-space: nowrap; background: color-mix(in srgb, var(--card-background-color, var(--ha-card-background)) 85%, transparent); padding: 0 6px; border-radius: 4px; pointer-events: none; }
  .chart .mark.below { transform: translateY(2px); }
  .chart .mark.pre { border-left: 3px solid var(--warning-color); font-weight: 400; }
  .chart .time { position: absolute; bottom: -20px; font-size: 0.75rem; color: var(--secondary-text-color); }
  .chart .t0 { left: 0; }
  .chart .t1 { right: 0; }
  .chart .time.now { transform: translateX(-50%); }
  .chart .now-dot { position: absolute; width: 8px; height: 8px; margin: -4px 0 0 -4px; border-radius: 50%; background: var(--primary-color); box-shadow: 0 0 0 2px var(--card-background-color, var(--ha-card-background)); pointer-events: none; }
  .chart .fc-arrow { position: absolute; right: -2px; transform: translateY(-50%); font-size: 0.9rem; line-height: 1; color: color-mix(in srgb, var(--primary-color) 60%, transparent); pointer-events: none; }
  .chart-wrap { padding-bottom: 20px; }
  .actions { display: flex; gap: 12px; flex-wrap: wrap; }
  .actions:empty { display: none; }
  .actions button { flex: 1 1 180px; }
  .end { display: flex; justify-content: flex-end; border-top: 1px solid var(--divider-color); padding-top: 8px; }
  .finish { min-height: 44px; border-radius: 12px; background: none; color: var(--secondary-text-color); font-size: 0.95rem; padding: 0 12px; text-decoration: underline; text-underline-offset: 3px; }
  .timer { display: grid; gap: 12px; }
  .settings { display: grid; gap: 12px; }
  .settings .primary { width: 100%; }
  .timer .bar-row { display: flex; align-items: center; gap: 12px; }
  .timer-toggle { min-height: 44px; border-radius: 12px; background: none; padding: 0 8px 0 0; display: inline-flex; align-items: center; gap: 8px; font-size: 0.95rem; color: var(--secondary-text-color); }
  .timer-toggle .chev { display: inline-block; transition: transform 0.2s ease; }
  .timer-toggle[aria-expanded="true"] .chev { transform: rotate(90deg); }
  .timer .tv { font-size: 1.8rem; font-weight: 500; line-height: 1.1; font-variant-numeric: tabular-nums; }
  .timer .tv.due { color: var(--error-color); }
  .timer .tbtns { display: flex; gap: 8px; flex-wrap: wrap; }
  .timer .tbtns button { flex: 1 1 120px; }

  @media (prefers-reduced-motion: reduce) { .bar .fill, .timer-toggle .chev { transition: none; } }

  @container (min-width: 720px) {
    .temp .value { font-size: 4rem; }
    .idle { grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); align-items: start; }
    .idle .side { position: sticky; top: 0; }
    .run { grid-template-columns: minmax(0, 2fr) minmax(0, 3fr); align-items: start; }
    .chart { height: 260px; }
  }
`;

class InkbirdCookCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._config = {};
    this._hass = null;
    this._presets = null;
    this._presetsConn = null;
    this._sel = { food: null, doneness: null, target: 60, mode: "target", low: 50, pre: 0, oven: "", ovenBad: false };
    this._selUnit = "°C";
    this._sessionKey = null; // cook_start state the session data belongs to
    this._session = null; // websocket session (start temperature, deg C)
    this._curve = []; // [[ms, value in the HA unit], ...]
    this._curveKey = null;
    this._lastTempState = null;
    this._busy = 0; // pending service calls
    this._pending = new Map(); // key of a queued call -> its promise (duplicate taps)
    this._queue = Promise.resolve();
    this._error = "";
    this._html = null; // full markup of the last render
    this._frame = null; // structure of the rendered DOM
    this._parts = {}; // part markup as it is in the DOM
    this._timer = null;
    this._tick = null; // 1 s interval while the device timer runs
    this._connected = false;
    this._entities = null;
    this._entitiesFrom = null;
    this._rendering = false; // inside _render (no re-entry)
    this._renderAgain = false;
    this._gestureEl = null; // button under a pressed pointer
    this._gestureEnd = null;
    this._repeat = null; // { el, delay, interval, started } of a held stepper button
    this._suppressClick = null; // the click after a hold that repeated
    this._windowOn = false; // window-level end-of-gesture listeners registered
    this._timerOpen = false;
    // Chart tween (_chartAnimate): the model shown (final), when, the frame
    // on screen mid-tween, the running tween and its animation frame.
    this._chartNext = null;
    this._chartShown = null;
    this._chartShownAt = 0;
    this._chartCur = null;
    this._chartTween = null;
    this._chartRaf = null;
    this._chartRoot = null;
    this._chartPlan = "";
    this._chartStepBound = () => this._chartStep();
    this._settingsOpen = false; // running custom cook: settings section
    this._custom = null; // last custom settings (websocket session, deg C)
    this._selEdited = false; // custom values changed in the form since the prefill
    this._edit = null; // its edited values (display unit), null = unchanged
    this._editVer = 0; // counts edits (one made while Apply runs is kept)
    this._editBase = null; // running values when the edit copy was taken
    this._axisEnd = null; // right end of the chart while a forecast is missing
    this._timerMin = null; // duration picked in the card (minutes), null = entity's
    // A pointer released or cancelled anywhere (outside the card, over a
    // replaced node) still ends the gesture.
    this._windowUpBound = () => this._onPointerUp();
    this._windowCancelBound = () => this._endGesture();
    this._say = ""; // text of the polite live region (stepper value, ETA state)
    this._etaSay = undefined;
    const root = this.shadowRoot;
    root.addEventListener("click", (ev) => this._onClick(ev));
    root.addEventListener("input", (ev) => this._onField(ev, "input"));
    root.addEventListener("change", (ev) => this._onField(ev, "change"));
    root.addEventListener("pointerdown", (ev) => this._onPointerDown(ev));
    root.addEventListener("pointerup", () => this._onPointerUp());
    root.addEventListener("pointercancel", () => this._endGesture());
    root.addEventListener("pointerout", (ev) => this._onPointerOut(ev));
    root.addEventListener("contextmenu", (ev) => {
      // Long press on a stepper is a repeat, not a context menu.
      if (this._actionEl(ev, true) && typeof ev.preventDefault === "function") ev.preventDefault();
    });
    root.addEventListener("focusout", (ev) => {
      // Focus moves to a control of the card: its click handler renders.
      const to = ev && ev.relatedTarget;
      if (to && typeof root.contains === "function" && root.contains(to)) return;
      // Deferred: a focused button removed by a render fires focusout during
      // that render (Chromium); rendering inside it breaks the DOM update.
      queueMicrotask(() => this._render());
    });
  }

  static getConfigElement() {
    return document.createElement("inkbird-cook-card-editor");
  }

  static getStubConfig(hass) {
    const reg = (hass && hass.entities) || {};
    const temp = Object.values(reg).find((e) => e.platform === DOMAIN && e.translation_key === "temperature");
    return temp ? { entity: temp.entity_id } : {};
  }

  setConfig(config) {
    if (!config || typeof config !== "object") throw new Error("Invalid configuration");
    this._config = { ...config };
    this._entities = null;
    this._render();
  }

  set hass(hass) {
    this._hass = hass;
    this._sync();
    this._render();
  }

  get hass() {
    return this._hass;
  }

  connectedCallback() {
    this._connected = true;
    if (!this._timer && typeof setInterval === "function") {
      // Remaining minutes count down without a state change.
      this._timer = setInterval(() => this._render(), 30000);
    }
    this._render();
  }

  disconnectedCallback() {
    this._connected = false;
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    this._setTick(false);
    this._chartStop();
    this._stopRepeat();
    this._endGesture();
  }

  // Seconds of the device timer tick only while it runs and the card is shown.
  _setTick(on) {
    if (on && !this._tick && this._connected && typeof setInterval === "function") {
      this._tick = setInterval(() => this._render(), 1000);
    } else if (!on && this._tick) {
      clearInterval(this._tick);
      this._tick = null;
    }
  }

  getCardSize() {
    return 8;
  }

  getGridOptions() {
    return { columns: 12, min_columns: 6 };
  }

  // ---------------------------------------------------------- data

  _loc() {
    return localeOf(this._hass);
  }

  _ents() {
    const reg = this._hass && this._hass.entities;
    if (!this._entities || this._entitiesFrom !== reg) {
      this._entities = findEntities(this._hass, this._config);
      this._entitiesFrom = reg;
    }
    return this._entities;
  }

  _st(key) {
    const id = this._ents().ids[key];
    return id && this._hass ? this._hass.states[id] : undefined;
  }

  // Unit of an entity as HA reports it; HA unit system when missing.
  _unit(key, loc = this._loc()) {
    return unitOf(this._st(key), loc.unit);
  }

  // Units of the start form: target/low numbers and the oven number.
  _formUnits(loc = this._loc()) {
    return { unit: this._unit("number.target_temperature", loc), ovenUnit: this._unit("number.oven_temperature", loc) };
  }

  // Oven value that means "not set": the entity's minimum (fallback 0).
  _ovenClearValue() {
    const st = this._st("number.oven_temperature");
    const min = Number(st && st.attributes && st.attributes.min);
    return Number.isFinite(min) ? min : 0;
  }

  _target() {
    const { deviceId, ids } = this._ents();
    return deviceId ? { device_id: deviceId } : { entity_id: ids["sensor.temperature"] };
  }

  _sync() {
    const hass = this._hass;
    if (!hass) return;
    const { unit, ovenUnit } = this._formUnits();
    if (unit !== this._selUnit) {
      // Custom values are kept in the display unit: start over in the new one.
      const lim = LIMITS[unit];
      Object.assign(this._sel, { target: lim.def, low: lim.def - lim.gap });
      this._selUnit = unit;
    }
    if (ovenUnit !== this._selOvenUnit) {
      Object.assign(this._sel, { oven: "", ovenBad: false });
      this._selOvenUnit = ovenUnit;
    }
    if (this._presetsConn !== hass.connection) {
      this._presetsConn = hass.connection;
      hass
        .callWS({ type: `${DOMAIN}/presets` })
        .then((p) => {
          this._presets = p;
          this._render();
        })
        .catch(() => {});
    }
    const start = this._st("sensor.cook_start");
    const startKey = known(start) ? start.state : null;
    if (startKey !== this._sessionKey) {
      this._sessionKey = startKey;
      this._session = null;
      // A new cook starts with its settings collapsed and unedited.
      this._settingsOpen = false;
      this._edit = null;
      this._axisEnd = null;
      this._curve = [];
      this._curveKey = startKey;
      if (startKey) this._loadSession(startKey);
      // No cook (first view, a cook ended): the custom settings, which a
      // cook may just have changed.
      else if (this._hass.callWS) this._fetchSession(null);
    }
    const temp = this._st("sensor.temperature");
    if (startKey && temp && temp !== this._lastTempState) {
      const v = num(temp);
      const t = Date.parse(temp.last_updated || temp.last_changed || "");
      const last = this._curve[this._curve.length - 1];
      if (v !== null && Number.isFinite(t) && (!last || t > last[0])) this._curve.push([t, v]);
    }
    this._lastTempState = temp;
    // Duration changed on the entity (our set_value or elsewhere): show it.
    const dur = num(this._st(TIMER_KEYS.duration));
    if (dur !== this._lastTimerDur) {
      if (this._lastTimerDur !== undefined) this._timerMin = null;
      this._lastTimerDur = dur;
    }
  }

  _fetchSession(startKey) {
    this._hass
      .callWS({ type: `${DOMAIN}/session`, ...this._target() })
      .then((res) => {
        // The last custom settings (deg C; integration store, per device).
        if (res && "custom" in res) {
          this._custom = res.custom || null;
          // No cook, "Eigene" already picked and nothing being edited (e.g.
          // the form of the last start, changed since by update_cook): the
          // stored settings again.
          const p = this._presets;
          if (startKey === null && p && this._sel.food === p.custom_index && !this._selEdited) {
            this._prefillCustom({ ...this._formUnits(), t: this._loc().t });
            this._render();
          }
        }
        if (this._sessionKey === startKey) {
          this._session = res && res.session;
          this._render();
        }
      })
      .catch(() => {});
  }

  _loadSession(startKey) {
    const hass = this._hass;
    this._fetchSession(startKey);
    const tempId = this._ents().ids["sensor.temperature"];
    if (!tempId) return;
    hass
      .callWS({
        type: "history/history_during_period",
        start_time: new Date(Date.parse(startKey)).toISOString(),
        entity_ids: [tempId],
        minimal_response: true,
        no_attributes: true,
        significant_changes_only: false,
      })
      .then((res) => {
        if (this._curveKey !== startKey) return;
        const past = historyPoints(res && res[tempId]);
        const first = past.length ? past[past.length - 1][0] : -Infinity;
        this._curve = [...past, ...this._curve.filter((p) => p[0] > first)];
        this._render();
      })
      .catch(() => {});
  }

  // ---------------------------------------------------------- actions

  // Element with data-action on the event path (with data-repeat only: a stepper).
  _actionEl(ev, repeatOnly = false) {
    const path = ev && typeof ev.composedPath === "function" ? ev.composedPath() : [];
    const el = path.find((n) => n && n.dataset && n.dataset.action);
    return el && (!repeatOnly || el.dataset.repeat) ? el : null;
  }

  _onClick(ev) {
    const el = this._actionEl(ev);
    // The gesture ends with its click; the action below renders the update.
    if (this._gestureEnd) clearTimeout(this._gestureEnd);
    this._gestureEnd = null;
    this._gestureEl = null;
    this._listenWindow(false);
    this._stopRepeat();
    // Only the click that ends a repeating hold is dropped; a keyboard click
    // (detail 0) is never the tail of a press.
    const suppressed = el && el === this._suppressClick && !(ev && ev.detail === 0);
    this._suppressClick = null;
    // Steppers too take their first step here (a tap, or the keyboard): a
    // pan that starts on one ends in pointercancel and no click, so it
    // changes nothing.
    if (el && !el.disabled && !suppressed) this._onAction(el.dataset.action, el.dataset.value);
    if (this._html === null) this._render(); // parts skipped during the gesture
  }

  _onPointerDown(ev) {
    if (ev && ev.button !== undefined && ev.button !== 0) return;
    const el = this._actionEl(ev);
    if (this._gestureEnd) clearTimeout(this._gestureEnd);
    this._gestureEnd = null;
    this._gestureEl = el && !el.disabled ? el : null;
    this._suppressClick = null;
    this._stopRepeat();
    this._listenWindow(!!this._gestureEl);
    if (!el || el.disabled || !el.dataset.repeat) return;
    // Press-and-hold: pointerdown only arms the hold. Held for REPEAT_DELAY,
    // it steps and repeats; the click that follows is then dropped.
    const step = () => this._onAction(el.dataset.action, el.dataset.value);
    const r = { el, delay: null, interval: null, started: false };
    this._repeat = r;
    r.delay = setTimeout(() => {
      r.delay = null;
      if (this._repeat !== r) return;
      r.started = true;
      this._suppressClick = el;
      step();
      if (this._repeat === r) r.interval = setInterval(step, REPEAT_MS);
    }, REPEAT_DELAY);
  }

  // pointerup in the card or anywhere in the window (both may come).
  _onPointerUp() {
    this._stopRepeat();
    // Normally the click follows and ends the gesture; this is the fallback
    // when none comes (finger slid off the button, released outside).
    if (this._gestureEnd) clearTimeout(this._gestureEnd);
    this._gestureEnd = this._gestureEl ? setTimeout(() => this._endGesture(), 400) : null;
    if (!this._gestureEl) this._listenWindow(false);
  }

  _onPointerOut(ev) {
    const r = this._repeat;
    if (!r) return;
    const to = ev && ev.relatedTarget;
    if (to && typeof r.el.contains === "function" && r.el.contains(to)) return;
    const path = ev && typeof ev.composedPath === "function" ? ev.composedPath() : [];
    if (path.length && !path.includes(r.el)) return;
    this._stopRepeat();
  }

  _listenWindow(on) {
    if (on === this._windowOn) return;
    const w = typeof window !== "undefined" ? window : null;
    const fn = w && (on ? w.addEventListener : w.removeEventListener);
    if (typeof fn !== "function") return;
    this._windowOn = on;
    fn.call(w, "pointerup", this._windowUpBound, true);
    fn.call(w, "pointercancel", this._windowCancelBound, true);
    // Not capturing: only the window itself losing focus, not an element's blur.
    fn.call(w, "blur", this._windowCancelBound, false);
  }

  _stopRepeat() {
    const r = this._repeat;
    if (!r) return;
    this._repeat = null;
    if (r.delay) clearTimeout(r.delay);
    if (r.interval) clearInterval(r.interval);
  }

  // pointercancel (a pan took over), window blur, the fallback after a
  // release without click, disconnect: nothing pressed any more.
  _endGesture() {
    this._stopRepeat();
    this._suppressClick = null;
    this._listenWindow(false);
    if (this._gestureEnd) clearTimeout(this._gestureEnd);
    this._gestureEnd = null;
    if (!this._gestureEl) return;
    this._gestureEl = null;
    if (this._html === null) this._render(); // catch up on skipped parts
  }

  _onField(ev, kind) {
    const el = ev.target;
    if (!el || !el.dataset || !el.dataset.field) return;
    // Unparsable text: value is "" with validity.badInput, not a clear.
    const bad = !!(el.validity && el.validity.badInput);
    if (el.dataset.field === "oven-start") {
      if (kind === "input") this._onAction("oven-input", el.value, bad);
      else if (bad) {
        el.value = "";
        this._onAction("oven-input", "", false);
      }
    } else if (el.dataset.field === "oven-run" && kind === "change") {
      const value = el.value;
      const parsed = bad ? null : ovenInput(value, this._formUnits().ovenUnit);
      // Invalid, or the value the entity already has (e.g. 160.3 for 160):
      // reset this input in place only, nothing to send; no re-render
      // during the gesture, so a tap on "Aus" right after still hits it.
      const current = this._ovenEntityText();
      if (parsed === null || String(parsed || "") === current) {
        el.value = current;
        return;
      }
      this._onAction("oven", value, bad, el);
    }
  }

  _onAction(action, value, bad = false, el = null) {
    const sel = this._sel;
    const p = this._presets;
    const units = { ...this._formUnits(), t: this._loc().t };
    const lim = LIMITS[units.unit];
    switch (action) {
      case "food": {
        const index = Number(value);
        // Picking "Eigene": the last custom settings (not while it is
        // already picked - values being edited stay).
        if (p && index === p.custom_index && sel.food !== index) this._prefillCustom(units);
        sel.food = index;
        sel.doneness = initialDoneness(p && p.foods[index]);
        break;
      }
      case "doneness":
        // Remembered only when a cook is started with it (_start).
        sel.doneness = Number(value);
        break;
      case "target":
      case "mode":
      case "low":
        this._adjust(sel, action, value, units, lim);
        this._selEdited = true;
        break;
      case "low-toggle":
        return this._onAction("mode", customMode(sel) === "range" ? "target" : "range");
      case "settings-toggle":
        // Opened: the running values again (an unsent edit is dropped).
        this._settingsOpen = !this._settingsOpen;
        this._edit = null;
        break;
      case "edit-target":
      case "edit-mode":
      case "edit-low":
      case "edit-pre": {
        // The first change takes a copy of the running values (and keeps
        // them as the base Apply compares with, so a change made elsewhere
        // meanwhile is not reverted); renders show the copy, never wipe it.
        if (!this._edit) this._editBase = this._runningSettings();
        const edit = this._edit || { ...this._editBase };
        if (action === "edit-pre") edit.pre = Number(value);
        else this._adjust(edit, action.slice(5), value, units, lim);
        this._edit = edit;
        this._editVer++;
        break;
      }
      case "edit-apply":
        return this._applySettings();
      case "timer-toggle":
        this._timerOpen = !this._timerOpen;
        break;
      case "timer-dur": {
        const { min, max } = this._timerLimits();
        const base = this._timerMinutes() ?? min;
        this._timerMin = Math.min(max, Math.max(min, base + Number(value)));
        this._say = `${units.t.duration} ${this._timerMin}${NB}min`;
        break;
      }
      case "timer-countdown":
        return this._startTimer(true);
      case "timer-count-up":
        return this._startTimer(false);
      case "timer-reset": {
        const id = this._ents().ids[TIMER_KEYS.reset];
        return id ? this._call("button", "press", { entity_id: id }) : undefined;
      }
      case "pre":
        sel.pre = Number(value);
        this._selEdited = true;
        break;
      case "oven-input":
        // Typed into the start form: the focused field's part is kept, the
        // Start button is updated.
        sel.oven = bad ? "" : String(value ?? "");
        sel.ovenBad = bad;
        this._selEdited = true;
        break;
      case "oven":
        return this._setOven(bad ? null : ovenInput(value, units.ovenUnit), el);
      case "oven-clear":
        return this._setOven(0);
      case "start":
        return this._start();
      case "finish":
        return this._call(DOMAIN, "finish_cook", {}, this._target());
      case "mute": {
        const mute = this._ents().ids["button.mute_alarm"];
        if (mute) return this._call("button", "press", { entity_id: mute });
        return undefined;
      }
      default:
        return undefined;
    }
    this._render();
    return undefined;
  }

  // The start form's custom values from the stored settings (deg C, from
  // the integration), in the display units; the defaults without them.
  // Pre-alarm in target mode only.
  _prefillCustom(units) {
    this._selEdited = false;
    const c = this._custom;
    const lim = LIMITS[units.unit];
    const sel = this._sel;
    const show = (v) => (v === null || v === undefined ? null : Math.round(units.unit === "°F" ? cToF(v) : v));
    if (!c || !["target", "range", "low"].includes(c.mode)) {
      Object.assign(sel, { mode: "target", target: lim.def, low: lim.def - lim.gap, pre: 0, oven: "", ovenBad: false });
      return;
    }
    const target = show(c.target) ?? lim.def;
    let low = show(c.low) ?? target - lim.gap;
    if (c.mode === "range" && low >= target) low = target - 1;
    const oven = c.oven_temperature ? Math.round(units.ovenUnit === "°F" ? cToF(c.oven_temperature) : c.oven_temperature) : "";
    Object.assign(sel, {
      mode: c.mode,
      target: Math.min(lim.max, Math.max(lim.min, target)),
      low: Math.min(lim.max, Math.max(lim.min, low)),
      pre: c.mode === "target" && PRE_ALARMS.includes(c.pre_alarm) ? c.pre_alarm : 0,
      oven: String(oven),
      ovenBad: false,
    });
    delete sel.lowOn;
  }

  // Stepper and mode changes of the custom values (start form or running
  // settings): target above the lower limit in range mode, lower limit
  // below the target unless it is alone.
  _adjust(sel, action, value, units, lim) {
    if (action === "target") {
      const range = customMode(sel) === "range";
      const min = range ? sel.low + 1 : lim.min;
      sel.target = Math.min(lim.max, Math.max(min, sel.target + Number(value)));
      this._say = `${range ? units.t.high : units.t.target} ${sel.target}${NB}${units.unit}`;
    } else if (action === "mode") {
      const from = customMode(sel);
      if (!["target", "range", "low"].includes(value) || value === from) return;
      if (from === "target") sel.low = Math.max(lim.min, sel.target - lim.gap);
      if (value === "range" && sel.low >= sel.target) sel.target = Math.min(lim.max, sel.low + 1);
      if (value === "range" && sel.low >= sel.target) sel.low = sel.target - 1;
      sel.mode = value;
      delete sel.lowOn;
    } else if (action === "low") {
      const max = customMode(sel) === "low" ? lim.max : sel.target - 1;
      sel.low = Math.min(max, Math.max(lim.min, sel.low + Number(value)));
      this._say = `${units.t.low} ${sel.low}${NB}${units.unit}`;
    }
  }

  // update_cook with the changed settings. On success the section closes
  // and "Applied" is announced, unless it was edited again while the call
  // ran (that edit stays); the session is re-read (its pre-alarm).
  async _applySettings() {
    const edit = this._edit;
    if (!edit) return;
    const { unit } = this._formUnits();
    const data = updatePayload(edit, unit, this._editBase);
    if (!Object.keys(data).length) return;
    const ver = this._editVer;
    const ok = await this._call(DOMAIN, "update_cook", data, this._target());
    if (ok && this._editVer === ver) {
      this._edit = null;
      this._settingsOpen = false;
      this._say = this._loc().t.applied;
    }
    if (ok && this._sessionKey) this._fetchSession(this._sessionKey);
    this._render();
  }

  async _start() {
    const { unit, ovenUnit } = this._formUnits();
    const data = startPayload(this._sel, this._presets, unit, ovenUnit);
    if (!data) return;
    const food = this._presets.foods[this._sel.food];
    if (food && data.doneness !== undefined) storeDoneness(food.key, data.doneness);
    // Started: the form is no edit any more (the stored custom settings
    // are taken again when they change, e.g. by update_cook).
    if (await this._call(DOMAIN, "start_cook", data, this._target())) this._selEdited = false;
  }

  // Timer duration limits (minutes) of the number entity.
  _timerLimits() {
    const a = (this._st(TIMER_KEYS.duration) || {}).attributes || {};
    const min = Number.isFinite(Number(a.min)) ? Number(a.min) : 1;
    const max = Number.isFinite(Number(a.max)) ? Number(a.max) : 1439;
    return { min, max };
  }

  // Duration shown and used for a start: picked in the card, else the entity's.
  _timerMinutes() {
    if (this._timerMin !== null) return this._timerMin;
    const v = num(this._st(TIMER_KEYS.duration));
    return v === null ? null : Math.round(v);
  }

  // Sets the picked duration first (if it differs), then presses the button.
  async _startTimer(countdown) {
    const ids = this._ents().ids;
    const button = ids[countdown ? TIMER_KEYS.countdown : TIMER_KEYS.countUp];
    if (!button) return;
    const want = this._timerMinutes();
    const have = num(this._st(TIMER_KEYS.duration));
    if (ids[TIMER_KEYS.duration] && want !== null && want !== have) {
      const ok = await this._call("number", "set_value", { entity_id: ids[TIMER_KEYS.duration], value: want });
      if (!ok) return;
    }
    await this._call("button", "press", { entity_id: button });
  }

  _ovenEntityText() {
    const v = num(this._st("number.oven_temperature"));
    return v !== null && v > this._ovenClearValue() ? String(Math.round(v)) : "";
  }

  // value: entity unit, 0 = clear, null = invalid input. An invalid field was
  // already reset in place (_onField); nothing is re-rendered here.
  // el: the running view's input. When the call is done (success or not) it
  // shows the entity's value again, in place (a focused part is not rebuilt):
  // after an error the old value; after success the new one (the value sent
  // while the state update is still on its way). Not if typed into since.
  async _setOven(value, el = null) {
    const id = this._ents().ids["number.oven_temperature"];
    if (!id || value === null) return;
    // Clear = the entity's minimum (0 deg C is 32 deg F; HA rejects 0 in deg F).
    const v = value === 0 ? this._ovenClearValue() : value;
    const before = this._ovenEntityText();
    const typed = el ? el.value : null;
    const ok = await this._call("number", "set_value", { entity_id: id, value: v });
    if (!el || el.value !== typed) return;
    const now = this._ovenEntityText();
    el.value = ok && now === before ? String(value || "") : now;
  }

  // Calls run one after the other; a later tap is queued, never dropped.
  // Only an identical call that is still pending is ignored (double tap).
  _call(domain, service, data, target) {
    if (!this._hass) return Promise.resolve();
    const key = JSON.stringify([domain, service, data, target || null]);
    // Double tap: the pending call's own promise (not the queue tail, which
    // may be a later, different call).
    if (this._pending.has(key)) return this._pending.get(key);
    this._busy++;
    this._error = "";
    // Resolves true when the service call succeeded. Queued before anything
    // can throw, and the counters are restored whatever happens.
    const run = async () => {
      try {
        await this._hass.callService(domain, service, data, target);
        return true;
      } catch (err) {
        this._error = (err && (err.message || err.code)) || this._loc().t.failed;
        return false;
      } finally {
        this._pending.delete(key);
        this._busy = Math.max(0, this._busy - 1);
        this._render();
      }
    };
    const promise = this._queue.then(run, run);
    this._pending.set(key, promise);
    this._queue = promise;
    this._render();
    return promise;
  }

  // ---------------------------------------------------------- render

  _build() {
    const b = partBuilder();
    const frame = `<style>${STYLE}</style>${this._hass ? this._cardHtml(b.part) : "<ha-card></ha-card>"}`;
    return b.assemble(frame);
  }

  _buildHtml() {
    return this._build().html;
  }

  // Never re-entrant and never throws: a render requested during a render
  // runs right after it; after an error the next render rebuilds everything.
  _render() {
    if (this._rendering) {
      this._renderAgain = true;
      return;
    }
    this._rendering = true;
    try {
      this._renderNow();
    } catch (err) {
      this._html = null;
      this._frame = null;
      if (typeof console !== "undefined" && console.warn) console.warn("inkbird-cook-card: render failed", err);
    } finally {
      this._rendering = false;
    }
    if (this._renderAgain) {
      this._renderAgain = false;
      queueMicrotask(() => this._render());
    }
  }

  _renderNow() {
    const root = this.shadowRoot;
    if (!root) return;
    this._renderDom(root);
    this._chartAnimate(root);
    // Live region: frame-level node, never inside a replaced part; its text
    // is set here, not in the markup (a change does not rebuild anything).
    const live = typeof root.querySelector === "function" ? root.querySelector("[data-live]") : null;
    if (live && live.textContent !== this._say) live.textContent = this._say;
  }

  _renderDom(root) {
    const { frame, parts, html } = this._build();
    this._setTick(this._timerTicking);
    if (html === this._html) return;
    const focused = root.activeElement || null;
    const active = focused && focused.tagName === "INPUT" ? focused : null;
    // While a pointer is down: neither the pressed nor the focused button is
    // replaced (Chromium focuses a button on press), so the click lands.
    const keep = [active];
    if (this._gestureEl) keep.push(this._gestureEl, focused);
    if (frame === this._frame && typeof root.querySelector === "function") {
      // Same structure: replace only the changed parts, keep the focused one.
      let ok = true;
      let skipped = false;
      for (const [key, markup] of Object.entries(parts)) {
        if (markup === this._parts[key]) continue;
        const el = root.querySelector(`ib-part[data-part="${key}"]`);
        if (!el) {
          ok = false;
          break;
        }
        if (keep.some((n) => n && el.contains(n))) {
          skipped = true; // updated on the next render after focus / gesture ends
          continue;
        }
        // Same structure: values updated in place (text, attributes), the
        // nodes stay - replacing them above the viewport moved the page on
        // WebKit (no scroll anchoring). Else replaced.
        if (!morphPart(el, markup)) el.innerHTML = markup;
        this._parts[key] = markup;
      }
      if (ok) {
        this._html = skipped ? null : html;
        return;
      }
    }
    root.innerHTML = html;
    this._html = html;
    this._frame = frame;
    this._parts = { ...parts };
    // Structure changed under a focused field: put the same node back.
    const field = active && active.dataset && active.dataset.field;
    if (field && typeof root.querySelector === "function") {
      const fresh = root.querySelector(`[data-field="${field}"]`);
      if (fresh && typeof fresh.replaceWith === "function") {
        fresh.replaceWith(active);
        if (typeof active.focus === "function") active.focus({ preventScroll: true });
      }
    }
  }

  _cardHtml(part) {
    const loc = this._loc();
    const temp = this._st("sensor.temperature");
    const online = known(temp) || (temp && temp.state === "unknown");
    const running = known(this._st("sensor.cook_start"));
    let body = "";
    this._timerTicking = false;
    this._chartNext = null; // set by _chartHtml when the chart is shown
    if (!online) body = part("offline", this._offlineHtml(running));
    else if (running) body = this._runningHtml(temp, part, loc);
    else body = `${this._idleHtml(part, loc)}${this._timerHtml(part, loc, true)}`;
    return `<ha-card lang="${loc.lang}" class="${online ? "on" : "off"}">${part("head", this._headHtml(temp, online, loc))}${body}<div class="sr" aria-live="polite" data-live></div></ha-card>`;
  }

  _errorHtml() {
    return this._error ? `<div class="error" role="alert">${esc(this._error)}</div>` : "";
  }

  _headHtml(temp, online, loc) {
    const { t } = loc;
    const unit = unitOf(temp, loc.unit);
    const probe = num(this._st("sensor.probe_battery"));
    const station = num(this._st("sensor.station_battery"));
    const bats = online
      ? `<div class="bats"><span>${t.probe} ${fmt(probe, 0, loc)} %</span><span>${t.station} ${fmt(station, 0, loc)} %</span></div>`
      : "";
    return `<div class="head">
      <div class="temp"><span class="value">${online ? fmt(num(temp), 1, loc) : "—"}</span><span class="unit">${unit}</span></div>
      <div class="meta"><span class="conn"><span class="dot"></span><span class="txt">${online ? t.connected : t.disconnected}</span></span>${bats}</div>
    </div>`;
  }

  _name(item) {
    if (!item) return "";
    return this._loc().lang === "de" ? item.name : item.name_en || item.name;
  }

  _foodName(key) {
    const p = this._presets;
    return this._name(p && p.foods.find((f) => f.key === key));
  }

  _donenessName(key) {
    const p = this._presets;
    return this._name(p && p.doneness.find((x) => x.key === key));
  }

  _offlineHtml(running) {
    if (!running) return "";
    const food = this._st("sensor.cook_food");
    const name = known(food) ? this._foodName(food.state) : "";
    return name ? `<div class="offline-food">${esc(name)}</div>` : "";
  }

  _idleHtml(part, loc) {
    const p = this._presets;
    if (!p) return "";
    const { t } = loc;
    const { unit, ovenUnit } = this._formUnits(loc);
    const lim = LIMITS[ovenUnit];
    const sel = this._sel;
    const tiles = p.foods
      .map(
        (f) =>
          `<button class="tile${f.index === sel.food ? " sel" : ""}${f.index === p.custom_index ? " custom" : ""}" data-action="food" data-value="${f.index}" aria-pressed="${f.index === sel.food}">${esc(this._name(f))}</button>`
      )
      .join("");
    // Custom: frame-level markup with its values as parts, so a held stepper
    // button is never replaced while its value counts.
    let side = "";
    if (sel.food === p.custom_index) side = this._customHtml(part, loc);
    else if (sel.food !== null) side = part("pick", this._donenessHtml(p.foods[sel.food], loc));
    const ready = startPayload(sel, p, unit, ovenUnit) !== null;
    const oven =
      sel.food !== null && this._ents().ids["number.oven_temperature"]
        ? `<div class="oven"><div class="label">${t.ovenOptional}</div><div class="row">
        <input type="number" inputmode="decimal" min="${lim.ovenMin}" max="${lim.ovenMax}" step="1" placeholder="—" aria-label="${t.oven} ${ovenUnit}" data-field="oven-start" value="${esc(sel.oven)}"><span class="u">${ovenUnit}</span>
      </div></div>`
        : "";
    return `<div class="idle">
      ${part("foods", `<div class="foods">${tiles}</div>`)}
      <div class="side">${side}${part("oven", oven)}${part("start", `<button class="primary start" data-action="start"${ready && !this._busy ? "" : " disabled"}>${t.start}</button>`)}${part("error", this._errorHtml())}</div>
    </div>`;
  }

  _donenessHtml(food, loc) {
    if (!food) return "";
    const p = this._presets;
    const { unit } = this._formUnits(loc);
    const single = food.doneness.length === 1;
    const chips = food.doneness
      .map((d) => {
        const name = single ? "" : `<span class="n">${esc(this._name(p.doneness[d.index]))}</span>`;
        const value = unit === "°F" ? d.fahrenheit : d.celsius;
        return `<button class="chip${d.index === this._sel.doneness ? " sel" : ""}" data-action="doneness" data-value="${d.index}" aria-pressed="${d.index === this._sel.doneness}"><span class="c">${value} ${unit}</span>${name}</button>`;
      })
      .join("");
    return `<div><div class="label">${esc(this._name(food))}</div><div class="chips doneness">${chips}</div></div>`;
  }

  // Stepper −5 −1 value +1 +5; the buttons are static markup (held for
  // auto-repeat), only the value is a part. label: for the aria-labels.
  _stepperHtml(part, action, label, value, unit) {
    const btn = (d) => {
      const sign = d < 0 ? "−" : "+";
      const text = `${sign}${Math.abs(d)}`;
      return `<button class="step${Math.abs(d) > 1 ? " big" : ""}" data-action="${action}" data-value="${d}" data-repeat="1" aria-label="${esc(`${label} ${text} ${unit}`)}">${text}</button>`;
    };
    return `<div class="stepper" role="group" aria-label="${esc(label)}">${btn(-5)}${btn(-1)}${part(`${action}-val`, `<span class="val">${esc(value)}</span>`)}${btn(1)}${btn(5)}</div>`;
  }

  // sel: the values (start form or running settings); prefix: of the
  // actions and parts ("edit-" in the running view).
  _customHtml(part, loc, sel = this._sel, prefix = "") {
    const { t } = loc;
    const { unit } = this._formUnits(loc);
    const mode = customMode(sel);
    const modes = [
      ["target", t.modeTarget],
      ["range", t.modeRange],
      ["low", t.modeLow],
    ]
      .map(([m, name]) => `<button class="chip small${m === mode ? " sel" : ""}" data-action="${prefix}mode" data-value="${m}" aria-pressed="${m === mode}"><span class="c">${name}</span></button>`)
      .join("");
    const pres = PRE_ALARMS.map((v) => {
      const shown = unit === "°F" ? PRE_ALARM_F[v] : v;
      return `<button class="chip small${v === sel.pre ? " sel" : ""}" data-action="${prefix}pre" data-value="${v}" aria-pressed="${v === sel.pre}"><span class="c">${v ? `${shown} ${unit}` : t.off}</span></button>`;
    }).join("");
    // Range: the upper value is a limit, not a target.
    const high = mode === "range" ? t.high : t.target;
    const target =
      mode === "low" ? "" : `<div><div class="label">${high}</div>${this._stepperHtml(part, `${prefix}target`, high, `${sel.target} ${unit}`, unit)}</div>`;
    const low = mode === "target" ? "" : `<div><div class="label">${t.low}</div>${this._stepperHtml(part, `${prefix}low`, t.low, `${sel.low} ${unit}`, unit)}</div>`;
    // Pre-alarm with a target alone only: the Inkbird app turns it off with
    // a lower limit (INT11iCustomPresetActivity, switchLowTemp/switchPreAlarm).
    const pre = mode !== "target" ? "" : `<div><div class="label">${t.preAlarm}</div>${part(`${prefix}pre`, `<div class="chips">${pres}</div>`)}</div>`;
    return `<div class="options">
      <div><div class="label">${t.mode}</div>${part(`${prefix}mode`, `<div class="chips">${modes}</div>`)}</div>
      ${target}${low}${pre}
    </div>`;
  }

  // Device timer: a toggle row with the live time; opened: duration stepper,
  // count down / count up / reset. While a timer runs or rings only Reset
  // (and Mute) are offered. withMute: mute for a timer alarm (the running
  // view has its own mute button).
  _timerHtml(part, loc, withMute) {
    const ids = this._ents().ids;
    if (!ids[TIMER_KEYS.countdown] && !ids[TIMER_KEYS.countUp]) return "";
    const { t } = loc;
    const st = {};
    for (const [k, key] of Object.entries(TIMER_KEYS)) st[k] = this._st(key);
    const view = timerView(st, Date.now(), t);
    this._timerTicking = view.running && !!view.text && view.text !== t.timerDone;
    const due = view.alarm || view.text === t.timerDone;
    const live = part(
      "timer-live",
      view.text ? `<span class="tv${due ? " due" : ""}" role="timer">${esc(view.text)}</span>` : ""
    );
    const head = `<div class="bar-row"><button class="timer-toggle" data-action="timer-toggle" aria-expanded="${this._timerOpen}"><span class="chev" aria-hidden="true">›</span>${t.timer}</button>${live}</div>`;
    if (!this._timerOpen) return `<div class="timer">${head}</div>`;
    const active = view.running || view.alarm;
    const avail = (key) => ids[key] && (this._st(key) || {}).state !== "unavailable";
    const buttons = `<div class="tbtns">
        ${!active && avail(TIMER_KEYS.countdown) ? `<button class="secondary" data-action="timer-countdown">${t.countdown}</button>` : ""}
        ${!active && avail(TIMER_KEYS.countUp) ? `<button class="secondary" data-action="timer-count-up">${t.countUp}</button>` : ""}
        ${avail(TIMER_KEYS.reset) ? `<button class="secondary" data-action="timer-reset"${active ? "" : " disabled"}>${t.resetTimer}</button>` : ""}
        ${withMute && view.alarm && ids["button.mute_alarm"] ? `<button class="alarm" data-action="mute">${t.mute}</button>` : ""}
      </div>`;
    let stepper = "";
    if (!active && ids[TIMER_KEYS.duration]) {
      const minutes = this._timerMinutes();
      stepper = `<div><div class="label">${t.duration}</div>${this._stepperHtml(part, "timer-dur", t.duration, minutes === null ? "—" : `${minutes}${NB}min`, "min")}</div>`;
    }
    return `<div class="timer">${head}
      ${stepper}
      ${part("timer-buttons", buttons)}
    </div>`;
  }

  // Settings of the running cook as they are now (display unit of the target
  // number): mode, target, lower limit, pre-alarm.
  _runningSettings(loc = this._loc()) {
    const unit = this._unit("number.target_temperature", loc);
    const lim = LIMITS[unit];
    const state = (this._st("select.alarm_mode") || {}).state;
    const mode = ["target", "range", "low"].includes(state) ? state : "target";
    const round = (v) => (v === null ? null : Math.round(v));
    const target = round(num(this._st("number.target_temperature"))) ?? lim.def;
    let low = round(convertTemp(num(this._st("number.low_temperature")), this._unit("number.low_temperature", loc), unit));
    if (low === null || (mode !== "low" && low >= target)) low = Math.max(lim.min, target - lim.gap);
    return { mode, target, low, pre: mode === "low" ? 0 : preAlarmKey(this._st("select.pre_alarm"), this._session) };
  }

  // Values shown in the settings: the edited copy once something changed
  // (kept across renders), else the running values.
  _editSel() {
    return this._edit || this._runningSettings();
  }

  // Collapsible settings of a running custom cook (like the timer): the
  // start form's controls, prefilled; Apply sends update_cook (no new cook).
  _settingsHtml(part, loc, food, mode) {
    const p = this._presets;
    // Briefly unknown food, presets or mode: hidden, an edit is kept (it is
    // dropped only with a new cook, _sync).
    const custom = p && known(food) && p.foods[p.custom_index] && food.state === p.foods[p.custom_index].key;
    if (!custom || !["target", "range", "low"].includes(mode)) return "";
    const { t } = loc;
    const head = `<button class="timer-toggle" data-action="settings-toggle" aria-expanded="${this._settingsOpen}"><span class="chev" aria-hidden="true">›</span>${t.settings}</button>`;
    if (!this._settingsOpen) return `<div class="settings">${head}</div>`;
    const edit = this._editSel();
    const { unit } = this._formUnits(loc);
    const changed = !!this._edit && Object.keys(updatePayload(this._edit, unit, this._editBase)).length > 0;
    const ready = changed && !this._busy;
    return `<div class="settings">${head}
      ${this._customHtml(part, loc, edit, "edit-")}
      ${part("edit-apply", `<button class="primary" data-action="edit-apply"${ready ? "" : " disabled"}>${t.apply}</button>`)}
    </div>`;
  }

  _runningHtml(temp, part, loc) {
    const { t } = loc;
    // Each value in the unit of its own entity; the progress bar and chart
    // follow the temperature sensor.
    const unit = this._unit("number.target_temperature", loc);
    const tempUnit = unitOf(temp, loc.unit);
    const ovenUnit = this._unit("number.oven_temperature", loc);
    const lim = LIMITS[ovenUnit];
    const f = (v, d = 0) => fmt(v, d, loc);
    const mode = (this._st("select.alarm_mode") || {}).state;
    const target = num(this._st("number.target_temperature"));
    const low = convertTemp(num(this._st("number.low_temperature")), this._unit("number.low_temperature", loc), unit);
    const cur = num(temp);
    const food = this._st("sensor.cook_food");
    const doneness = this._st("sensor.cook_doneness");
    const foodName = known(food) ? this._foodName(food.state) : "";
    const parts = [];
    if (known(doneness)) parts.push(esc(this._donenessName(doneness.state)));
    let goal = target;
    let pill = "";
    if (mode === "range") {
      goal = low;
      // Upper limit unknown: name the lower limit only (never "target").
      parts.push(target === null ? `${t.low} ${f(low)} ${unit}` : `${t.range} ${f(low)}–${f(target)} ${unit}`);
      if (cur !== null && low !== null && target !== null && cur >= low && cur <= target) pill = `<span class="pill">${t.inRange}</span>`;
    } else if (mode === "low") {
      goal = null;
      parts.push(`${t.low} ${f(low)} ${unit}`);
    } else {
      parts.push(`${t.target} ${f(target)} ${unit}`);
    }

    goal = convertTemp(goal, unit, tempUnit);
    const pct = num(this._st("sensor.cook_progress"));
    let start = this._session ? this._session.start_temperature : null;
    if (start !== null && start !== undefined && tempUnit === "°F") start = cToF(start); // websocket: deg C
    const progress =
      mode === "low"
        ? ""
        : `<div class="progress">
        <div class="bar"><div class="fill" style="transform:scaleX(${pct === null ? 0 : Math.min(100, Math.max(0, pct)) / 100})"></div></div>
        <div class="ends"><span>${f(start)} ${tempUnit}</span><span class="pct">${pct === null ? "—" : `${f(pct)} %`}</span><span>${f(goal)} ${tempUnit}</span></div>
      </div>`;

    const etaSt = this._st("sensor.cook_eta");
    const ev = etaView(
      this._ents().ids["sensor.cook_eta"] ? etaSt || { state: "unknown" } : undefined,
      this._st("sensor.cook_finish"),
      Date.now(),
      loc,
      tempUnit,
      goal
    );
    let eta = "";
    // ETA state for the live region and the chart's text alternative: the
    // state and finish time, not the minutes left (no announcement a minute).
    let etaState = "";
    if (mode !== "low" && ev.done) {
      eta = `<div class="eta"><div class="wide"><div class="label">${t.status}</div><div class="v">${esc(ev.done)}</div></div></div>`;
      etaState = ev.done;
    } else if (mode !== "low" && ev.unreachable) {
      // Instead of a finish: the goal may not be reached (≈ asymptote).
      eta = `<div class="eta"><div class="wide"><div class="label">${t.status}</div><div class="v unreachable">${esc(ev.unreachable)}</div></div></div>`;
      etaState = ev.unreachable;
    } else if (mode !== "low") {
      // Note ("(ab +6 °C)", "(mit Garraum)") on its own small line, unbroken.
      eta = `<div class="eta">
        <div><div class="label">${t.finishAt}</div><div class="v">${ev.finish}</div></div>
        <div><div class="label">${t.remaining}</div><div class="v">${ev.left}</div>${ev.note || ev.reserve ? `<div class="note"${ev.note ? "" : ' aria-hidden="true"'}>${ev.note || NB}</div>` : ""}</div>
        ${ev.hint ? `<div class="hint">${ev.hint}</div>` : ""}
      </div>`;
      etaState = ev.finish !== "—" ? `${t.finishAt} ${ev.finish}` : ev.left !== "—" ? ev.left : "";
    }
    // Announce a change of the ETA state, not the first value.
    if (this._etaSay !== undefined && etaState !== this._etaSay && etaState) this._say = etaState;
    this._etaSay = etaState;

    // Oven: unit as the entity reports it; set_value takes that unit. Values
    // at or below the entity's minimum mean "not set".
    const ovenState = this._st("number.oven_temperature");
    const ovenValue = num(ovenState);
    const ovenSet = ovenValue !== null && ovenValue > this._ovenClearValue();
    const oven =
      ovenState && ovenState.state !== "unavailable"
        ? `<div class="oven"><div class="label">${t.oven}</div><div class="row">
        <input type="number" inputmode="decimal" min="${lim.ovenMin}" max="${lim.ovenMax}" step="1" placeholder="—" aria-label="${t.oven} ${ovenUnit}" data-field="oven-run" value="${ovenSet ? Math.round(ovenValue) : ""}"><span class="u">${ovenUnit}</span>
        ${ovenSet ? `<button class="chip small" data-action="oven-clear"><span class="c">${t.off}</span></button>` : ""}
      </div></div>`
        : "";

    // Buttons stay enabled while a call runs: taps are queued (_call).
    // Mute stays prominent (only during an alarm); finishing the cook is a
    // low-emphasis text button at the very end, apart from the controls.
    const alarm = ALARM_KEYS.some((k) => (this._st(k) || {}).state === "on");
    const actions = `<div class="actions">${alarm ? `<button class="alarm" data-action="mute">${t.mute}</button>` : ""}</div>`;
    const chartTarget = convertTemp(target, unit, tempUnit);
    const preKey = preAlarmKey(this._st("select.pre_alarm"), this._session);
    const marks = {
      mode,
      target: chartTarget,
      low: convertTemp(low, unit, tempUnit),
      pre: mode === "target" && preKey && chartTarget !== null ? chartTarget - preAlarmDelta(preKey, tempUnit) : null,
      forecast: mode === "low" ? [] : forecastPoints(etaSt, tempUnit),
    };
    // Keep the forecast's right end while the estimate briefly gives way to
    // stall / estimating, so the time axis does not jump back and forth;
    // dropped when done or in lower-limit-only mode.
    const etaNow = etaSt && etaSt.state;
    if (marks.forecast.length) this._axisEnd = marks.forecast[marks.forecast.length - 1][0];
    else if (etaNow !== "stall" && etaNow !== "estimating") this._axisEnd = null;
    marks.axisEnd = this._axisEnd;
    // The "now" dot only while the cook is not done.
    marks.done = etaNow === "done";

    return `<div class="run">
      <div class="left">
        ${part("what", `<div class="what"><div class="food">${esc(foodName)}${pill}</div><div class="sub">${parts.join(" · ")}</div></div>`)}
        ${part("progress", progress)}${part("eta", eta)}${part("oven", oven)}${part("actions", actions)}${this._settingsHtml(part, loc, food, mode)}${this._timerHtml(part, loc, false)}${part("error", this._errorHtml())}
      </div>
      ${part("chart", this._chartHtml(goal, loc, tempUnit, { ...marks, summary: [cur === null ? "" : `${f(cur, 1)}${NB}${tempUnit}`, parts[parts.length - 1], etaState].filter(Boolean).join(", ") }))}
    </div>
    ${part("finish", `<div class="end"><button class="finish" data-action="finish">${t.finish}</button></div>`)}`;
  }

  // marks: { mode, target, low, pre, forecast } in the chart unit. target
  // mode: dashed goal line labelled with its value, and a thin warning-
  // coloured dashed line at the pre-alarm (pre: its value, null = off);
  // range: shaded band low..target; low only: dashed lower-limit line.
  // forecast: [[ms, value], ...], a thinner dashed continuation of the curve
  // to the finish (the time axis then ends there). No value axis (no number
  // reads like a target).
  _chartHtml(goal, loc, unit = loc.unit, marks = { mode: "target", target: goal, low: null }) {
    const { t } = loc;
    const start = this._st("sensor.cook_start");
    const t0 = Date.parse(start ? start.state : "");
    const pts = this._curve.filter((p) => p[0] >= t0 - 60000);
    this._chartNext = null;
    if (!Number.isFinite(t0) || !pts.length) return `<div class="chart-wrap"><div class="chart"></div></div>`;
    // Right end: now to the minute, or the newest point; with a forecast its
    // end (the finish). A tick-only render (device timer, every second)
    // gives the same markup: no redraw.
    // Capped at FORECAST_SPAN x the elapsed time after now (at least
    // FORECAST_MIN_MS); marks.axisEnd keeps it while a forecast is missing.
    const forecast = marks.forecast || [];
    const nowMin = Math.floor(Date.now() / 60000) * 60000;
    const end = forecast.length ? forecast[forecast.length - 1][0] : marks.axisEnd || -Infinity;
    const span = Math.max(FORECAST_MIN_MS, FORECAST_SPAN * (nowMin - t0));
    const cap = nowMin + Math.floor(span / 60000) * 60000; // whole minutes
    const t1 = Math.max(nowMin, pts[pts.length - 1][0], Math.min(end, cap));
    // Capped forecast: the right label names the finish ("→ 21:40") and an
    // arrow ends the cut dashed line, so the edge is not read as the finish.
    const capped = forecast.length > 0 && end > t1;
    const f = (v) => fmt(v, 0, loc);
    const range = marks.mode === "range" && marks.low !== null && marks.target !== null;
    const lowOnly = marks.mode === "low" && marks.low !== null;
    const lineValue = range ? null : lowOnly ? marks.low : marks.mode === "low" ? null : goal;
    // Pre-alarm: target mode only, below a known goal.
    const pre = marks.mode === "target" && lineValue !== null && marks.pre !== null && marks.pre !== undefined ? marks.pre : null;
    const tailPts = reanchorForecast(forecast, pts[pts.length - 1]);
    let extra = range ? [marks.target, marks.low] : pre !== null ? [pre] : [];
    let g = curveGeometry(pts, t0, t1, lineValue, extra, tailPts);
    if (pre !== null && (g.goalY / CHART_H) * 100 < LABEL_PCT + 1) {
      // Room for the target label above its line (the pre-alarm's goes
      // below its own): a value above the goal widens the scale.
      extra = [pre, lineValue + (g.hi - g.lo) * 0.2];
      g = curveGeometry(pts, t0, t1, lineValue, extra, tailPts);
    }
    // Labels: target and pre-alarm - the target label above, the
    // pre-alarm's below its line, so neither sits in the gap reading like
    // the other's. At the left edge (CSS), away from the live end.
    const labelSpecs = [];
    if (range) labelSpecs.push({ kind: "band", side: "" });
    else if (g.goalY !== null) labelSpecs.push({ kind: "goal", side: pre !== null ? "above" : "" });
    if (pre !== null) labelSpecs.push({ kind: "pre", side: "below" });
    const model = {
      t0,
      t1,
      lo: g.lo,
      hi: g.hi,
      pts,
      tail: tailPts,
      goal: lineValue,
      extra,
      range,
      pre: pre !== null,
      capped,
      labels: labelSpecs,
      // The "now" dot while the cook runs (not when done).
      dot: !marks.done,
    };
    const frame = chartFrame(model, g);
    model.structure = [range, pre !== null, lineValue !== null, !!g.tail, frame.nowLabel, capped, model.dot, labelSpecs.length].join("|");
    model.head = pts[0][0];
    // Right time label: switched at the end of a tween (_chartText).
    model.right = capped ? `→${NB}${clock(new Date(end), loc)}` : clock(new Date(t1), loc);
    model.sig = JSON.stringify([t1, g.lo, g.hi, lineValue, extra, pts.length, pts[0], pts[pts.length - 1], tailPts]);
    this._chartNext = model;
    const markLabels = frame.labels;
    let mark = "";
    let markLabel = "";
    const labelHtml = (i, text, cls = "") => {
      const p = markLabels[i];
      return `<span class="mark${cls}${p.below ? " below" : ""}" style="top:${p.at.toFixed(1)}%">${text}</span>`;
    };
    let li = 0;
    if (range) {
      const { top, bottom } = frame.band;
      const edge = (y) =>
        `<line class="band-edge" x1="0" x2="${CHART_W}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" stroke="var(--success-color)" stroke-width="1" stroke-dasharray="3 4" vector-effect="non-scaling-stroke"></line>`;
      // Success-coloured band with thin dashed edges; the curve has no fill
      // in this mode, so the two never merge (light or dark theme).
      mark = `<rect class="band" x="0" y="${top.toFixed(1)}" width="${CHART_W}" height="${Math.max(1, bottom - top).toFixed(1)}" fill="color-mix(in srgb, var(--success-color) 22%, transparent)" stroke="none"></rect>${edge(top)}${edge(bottom)}`;
      markLabel = labelHtml(li++, `${t.range} ${f(marks.low)}–${f(marks.target)} ${unit}`);
    } else if (g.goalY !== null) {
      mark = `<line class="goal" x1="0" x2="${CHART_W}" y1="${g.goalY.toFixed(1)}" y2="${g.goalY.toFixed(1)}" stroke="var(--secondary-text-color)" stroke-width="1.5" stroke-dasharray="6 5" vector-effect="non-scaling-stroke"></line>`;
      // Range with unknown upper value: this line is the lower limit.
      const name = lowOnly || marks.mode === "range" ? t.low : t.target;
      markLabel = labelHtml(li++, `${name} ${f(lineValue)} ${unit}`);
    }
    if (pre !== null) {
      const y = g.extraY[0];
      mark += `<line class="pre" x1="0" x2="${CHART_W}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" stroke="var(--warning-color)" stroke-width="1" stroke-dasharray="3 4" vector-effect="non-scaling-stroke"></line>`;
      markLabel += labelHtml(li++, `${t.preAlarm} ${f(pre)} ${unit}`, " pre");
    }
    const area = range ? "" : `<path class="area" d="${g.area}" fill="color-mix(in srgb, var(--primary-color) 14%, transparent)" stroke="none"></path>`;
    // Forecast: same colour, thinner, dashed and faded - below the measured line.
    const tail = g.tail
      ? `<path class="forecast" d="${g.tail}" fill="none" stroke="color-mix(in srgb, var(--primary-color) 60%, transparent)" stroke-width="1.5" stroke-dasharray="5 5" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"></path>`
      : "";
    // "now" at the boundary of measured and forecast curve: a short tick on
    // the axis, its word only where it does not meet the time labels.
    let nowTick = "";
    let nowLabel = "";
    if (g.tail && g.nowX !== null) {
      nowTick = `<line class="now" x1="${g.nowX.toFixed(1)}" x2="${g.nowX.toFixed(1)}" y1="${CHART_H - 8}" y2="${CHART_H}" stroke="var(--secondary-text-color)" stroke-width="1.5" vector-effect="non-scaling-stroke"></line>`;
      if (frame.nowLabel) nowLabel = `<span class="time now" style="left:${frame.nowPct.toFixed(1)}%">${t.now}</span>`;
    }
    const arrow = frame.arrowPct !== null ? `<span class="fc-arrow" aria-hidden="true" style="top:${frame.arrowPct.toFixed(1)}%">→</span>` : "";
    // "Now" dot on the newest measured point (where the dashed forecast
    // starts): HTML over the chart, the SVG is stretched (preserveAspectRatio
    // none) and would make a circle an ellipse.
    const dot = model.dot ? `<span class="now-dot" aria-hidden="true" style="left:${frame.dotPct[0].toFixed(2)}%;top:${frame.dotPct[1].toFixed(2)}%"></span>` : "";
    const right = model.right;
    const alt = esc([t.chart, marks.summary].filter(Boolean).join(": "));
    return `<div class="chart-wrap"><div class="chart" role="img" aria-label="${alt}">
      <svg viewBox="0 0 ${CHART_W} ${CHART_H}" preserveAspectRatio="none" aria-hidden="true">
        <line x1="0" x2="${CHART_W}" y1="${CHART_H}" y2="${CHART_H}" stroke="var(--divider-color)" stroke-width="1" vector-effect="non-scaling-stroke"></line>
        ${mark}
        ${area}
        ${tail}${nowTick}
        <path class="line" d="${g.line}" fill="none" stroke="var(--primary-color)" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"></path>
      </svg>
      ${markLabel}${nowLabel}${dot}
      <span class="time t0">${clock(new Date(t0), loc)}</span><span class="time t1${capped ? " capped" : ""}">${right}</span>${arrow}
    </div></div>`;
  }

  // ---------------------------------------------------------- chart tween

  // After a render: a changed chart glides from what is shown (mid-tween:
  // the current frame) to the new model; see chartTweenPlan for when not.
  // One requestAnimationFrame loop per card, stopped when done. Returns the
  // plan (tests).
  _chartAnimate(root) {
    const next = this._chartNext;
    const now = Date.now();
    const raf = globalThis.requestAnimationFrame;
    const reduced = !!(globalThis.matchMedia && globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches);
    const hidden = typeof document !== "undefined" && document.hidden === true;
    let plan = chartTweenPlan(this._chartShown, next, { now, shownAt: this._chartShownAt, reduced, hidden });
    if (plan === "animate" && typeof raf !== "function") plan = "reduced";
    this._chartPlan = plan;
    if (plan === "same") return plan;
    const from = this._chartCur || this._chartShown;
    this._chartShown = next;
    this._chartShownAt = now;
    if (plan !== "animate") {
      this._chartStop();
      return plan;
    }
    this._chartRoot = root;
    this._chartTween = { from, to: next, start: now };
    this._chartCur = from;
    this._chartApply(from); // first frame at once: no flash of the new state
    this._chartText(from.right); // the old time label until the end
    if (!this._chartRaf) this._chartRaf = raf(this._chartStepBound);
    return plan;
  }

  _chartStep() {
    this._chartRaf = null;
    const tw = this._chartTween;
    if (!tw) return;
    const k = Math.min(1, (Date.now() - tw.start) / CHART_TWEEN_MS);
    const m = k >= 1 ? tw.to : tweenChart(tw.from, tw.to, ease(k));
    this._chartCur = k >= 1 ? null : m;
    this._chartApply(m);
    if (k >= 1) {
      this._chartText(tw.to.right);
      this._chartTween = null;
      return;
    }
    const raf = globalThis.requestAnimationFrame;
    // (disconnectedCallback stops the loop.)
    if (typeof raf === "function") this._chartRaf = raf(this._chartStepBound);
  }

  _chartStop() {
    if (this._chartRaf && typeof globalThis.cancelAnimationFrame === "function") globalThis.cancelAnimationFrame(this._chartRaf);
    this._chartRaf = null;
    this._chartTween = null;
    this._chartCur = null;
  }

  // Right time label (the finish or the axis end): the old one while the
  // chart glides, the new one at its end - not a jump at frame 0.
  _chartText(text) {
    const root = this._chartRoot;
    const host = root && typeof root.querySelector === "function" ? root.querySelector('ib-part[data-part="chart"]') : null;
    const el = host && typeof host.querySelector === "function" ? host.querySelector(".time.t1") : null;
    if (el && text !== undefined && el.textContent !== text) el.textContent = text;
  }

  // Writes one frame into the chart's elements (attributes and positions
  // only; the markup of the part stays the final one).
  _chartApply(m) {
    const root = this._chartRoot;
    const host = root && typeof root.querySelector === "function" ? root.querySelector('ib-part[data-part="chart"]') : null;
    if (!host || typeof host.querySelector !== "function" || !m) return;
    const g = chartGeometry(m);
    if (!g) return;
    const fr = chartFrame(m, g);
    const q = (sel) => host.querySelector(sel);
    const set = (el, attrs) => {
      if (!el) return;
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    };
    set(q("path.line"), { d: g.line });
    set(q("path.area"), { d: g.area });
    set(q("path.forecast"), { d: g.tail });
    if (g.goalY !== null) set(q("line.goal"), { y1: g.goalY.toFixed(1), y2: g.goalY.toFixed(1) });
    if (m.pre) set(q("line.pre"), { y1: g.extraY[0].toFixed(1), y2: g.extraY[0].toFixed(1) });
    if (m.range && fr.band) {
      set(q("rect.band"), { y: fr.band.top.toFixed(1), height: Math.max(1, fr.band.bottom - fr.band.top).toFixed(1) });
      const edges = typeof host.querySelectorAll === "function" ? host.querySelectorAll("line.band-edge") : [];
      [fr.band.top, fr.band.bottom].forEach((y, i) => set(edges[i], { y1: y.toFixed(1), y2: y.toFixed(1) }));
    }
    if (g.nowX !== null) set(q("line.now"), { x1: g.nowX.toFixed(1), x2: g.nowX.toFixed(1) });
    const marks = typeof host.querySelectorAll === "function" ? host.querySelectorAll(".mark") : [];
    fr.labels.forEach((p, i) => {
      const el = marks[i];
      if (!el) return;
      el.style.top = `${p.at.toFixed(1)}%`;
      el.classList.toggle("below", p.below);
    });
    const nowEl = q(".time.now");
    if (nowEl && fr.nowPct !== null) nowEl.style.left = `${fr.nowPct.toFixed(1)}%`;
    const arrowEl = q(".fc-arrow");
    if (arrowEl && fr.arrowPct !== null) arrowEl.style.top = `${fr.arrowPct.toFixed(1)}%`;
    const dotEl = q(".now-dot");
    if (dotEl) {
      dotEl.style.left = `${fr.dotPct[0].toFixed(2)}%`;
      dotEl.style.top = `${fr.dotPct[1].toFixed(2)}%`;
    }
  }
}

// Positions of one chart frame (markup and tween): label places, band, the
// "now" label, the arrow and the dot in % of the chart.
function chartFrame(m, g) {
  let band = null;
  if (m.range) {
    const [yHi, yLo] = g.extraY;
    band = { top: Math.min(yHi, yLo), bottom: Math.max(yHi, yLo) };
  }
  const ys = { band: band && band.top, goal: g.goalY, pre: m.pre ? g.extraY[0] : null };
  const labels = placeLabels((m.labels || []).map((l) => ({ y: ys[l.kind], side: l.side })));
  const nowPct = g.tail && g.nowX !== null ? (g.nowX / CHART_W) * 100 : null;
  return {
    band,
    labels,
    nowPct,
    nowLabel: nowPct !== null && nowPct > 18 && nowPct < 82,
    arrowPct: m.capped && g.tail && g.tipY !== null ? (g.tipY / CHART_H) * 100 : null,
    dotPct: [(g.dot[0] / CHART_W) * 100, (g.dot[1] / CHART_H) * 100],
  };
}

// ------------------------------------------------------------ editor

// Visual editor: the thermometer device (HA device selector limited to this
// integration via ha-form; a plain text field when ha-form is not loaded).
// Empty = the only configured thermometer. Picking a device drops `entity`.
class InkbirdCookCardEditor extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._config = {};
    this._hass = null;
    this._form = null;
    this._waiting = false;
    this.shadowRoot.addEventListener("change", (ev) => {
      const el = ev.target;
      if (el && el.dataset && el.dataset.field === "device_id") this._changed(String(el.value || "").trim());
    });
  }

  setConfig(config) {
    this._config = { ...(config || {}) };
    this._render();
  }

  set hass(hass) {
    this._hass = hass;
    this._render();
  }

  get hass() {
    return this._hass;
  }

  // Device shown: the configured one, else the device of `entity`.
  _deviceId() {
    if (this._config.device_id) return this._config.device_id;
    if (!this._config.entity) return "";
    return findEntities(this._hass, { entity: this._config.entity }).deviceId || "";
  }

  _changed(deviceId) {
    const config = { ...this._config };
    delete config.entity;
    if (deviceId) config.device_id = deviceId;
    else delete config.device_id;
    if (JSON.stringify(config) === JSON.stringify(this._config)) return;
    this._config = config;
    this.dispatchEvent(new CustomEvent("config-changed", { detail: { config }, bubbles: true, composed: true }));
  }

  _render() {
    const root = this.shadowRoot;
    const { t } = localeOf(this._hass);
    const value = this._deviceId();
    if (customElements.get("ha-form")) {
      if (!this._form) {
        this._form = document.createElement("ha-form");
        this._form.addEventListener("value-changed", (ev) => {
          const v = ev && ev.detail && ev.detail.value;
          this._changed((v && v.device_id) || "");
        });
        // Set once: a new schema or function on every hass update would make
        // ha-form re-render its selector each time. The texts follow the
        // current language when ha-form asks.
        this._form.schema = [{ name: "device_id", selector: { device: { filter: { integration: DOMAIN } } } }];
        this._form.computeLabel = () => localeOf(this._hass).t.editorDevice;
        this._form.computeHelper = () => localeOf(this._hass).t.editorHelp;
        root.innerHTML = "";
        root.appendChild(this._form);
      }
      this._form.hass = this._hass;
      if (!this._formData || this._formData.device_id !== (value || undefined)) {
        this._formData = { device_id: value || undefined };
        this._form.data = this._formData;
      }
      return;
    }
    // Fallback: text field; ha-form may still be loading - switch when it is.
    const field = root.querySelector && root.querySelector('[data-field="device_id"]');
    if (field) {
      if (root.activeElement !== field) field.value = value;
    } else {
      root.innerHTML = `<style>label { display: grid; gap: 4px; font: inherit; color: var(--primary-text-color); } input { min-height: 44px; box-sizing: border-box; border-radius: 8px; border: 1px solid var(--divider-color); background: var(--secondary-background-color); color: var(--primary-text-color); font: inherit; padding: 0 12px; } small { color: var(--secondary-text-color); }</style>
        <label>${esc(t.editorFallback)}<input data-field="device_id" value="${esc(value)}" autocomplete="off"><small>${esc(t.editorHelp)}</small></label>`;
    }
    if (!this._waiting && typeof customElements.whenDefined === "function") {
      this._waiting = true;
      customElements.whenDefined("ha-form").then(() => this._render(), () => {});
    }
  }
}

InkbirdCookCard.logic = {
  DOMAIN,
  findEntities,
  startPayload,
  ovenInput,
  etaView,
  localeOf,
  unitOf,
  fmt,
  clock,
  remainingText,
  remainingMinutes,
  historyPoints,
  curveGeometry,
  morphPart,
  sameShape,
  copyValues,
  chartGeometry,
  placeLabels,
  tweenPoints,
  tweenChart,
  chartTweenPlan,
  ease,
  forecastPoints,
  reanchorForecast,
  preAlarmKey,
  preAlarmDelta,
  updatePayload,
  customMode,
  storedDoneness,
  storeDoneness,
  initialDoneness,
  timerView,
  durationText,
  DONENESS_STORE,
  STRINGS,
  STYLE,
};

if (!customElements.get("inkbird-cook-card")) {
  customElements.define("inkbird-cook-card", InkbirdCookCard);
}
if (!customElements.get("inkbird-cook-card-editor")) {
  customElements.define("inkbird-cook-card-editor", InkbirdCookCardEditor);
}

window.customCards = window.customCards || [];
if (!window.customCards.some((c) => c.type === "inkbird-cook-card")) {
  window.customCards.push({
    type: "inkbird-cook-card",
    name: "Inkbird Thermometer – Cook card",
    description: "Cook with an Inkbird thermometer: presets, progress, finish time, curve, timer",
    preview: false,
  });
}

console.info(`%c INKBIRD-COOK-CARD %c ${CARD_VERSION} `, "font-weight: bold", "");
